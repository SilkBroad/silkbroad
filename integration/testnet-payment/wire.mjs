// EIP-3009 "exact" payment carried over the wire with a SilkBroad job.
// Buyer: signs one transferWithAuthorization for the offer's price, nonce bound to the job ID,
// and sends it in the x-silkbroad-payment header. Seller: verifies it against its own offer
// terms before running the job and journals it; submission happens after delivery (see pay.mjs).
//
// Batching (#66): an offer may advertise prepayJobs K. The buyer may then sign one authorization
// for n <= K jobs at once ({ ..., jobs: n }); that job runs on it, and the next n-1 jobs from the
// same buyer key carry only { credit: true } and draw on the prepaid balance. One on-chain transfer
// then pays for n jobs. The buyer risks at most n-1 prepaid jobs; the seller extends no credit.
//
// Metered offers (#104, #106: per second, per byte tunnels): the price is per unit, so the charge is only known
// after delivery. An offer with maxDeposit lets the buyer sign one deposit ({ ..., deposit: atoms }); each metered
// job may use the buyer key's whole remaining deposit as its limit, the receipt's charge is spent and the rest stays
// credit for the next job ({ credit: true }). The seller still extends no credit.
import { getAddress } from 'viem';
import { clock, insist, integer } from '../../src/protocol.mjs';
import { checkAuthorization, escrowIdOf, escrowTerms, typedAuthorization } from './exact.mjs';

export const SCHEME = 'exact-eip3009';
const WINDOW = 3600;
const MAX_HEADER = 1024;

function encodeHeader(value) { return Buffer.from(JSON.stringify(value)).toString('base64url'); }
function decodeHeader(text) {
  insist(typeof text === 'string' && text.length <= MAX_HEADER && /^[A-Za-z0-9_-]+$/.test(text), 'malformed payment header');
  const value = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  insist(value && typeof value === 'object', 'unexpected payment fields');
  const fields = Object.keys(value).sort().join();
  if (fields === 'credit') { insist(value.credit === true, 'malformed credit'); return { credit: true }; }
  insist(['from,signature,validBefore', 'from,jobs,signature,validBefore', 'deposit,from,signature,validBefore',
    'escrow,from,signature,validBefore'].includes(fields), 'unexpected payment fields');
  insist(typeof value.signature === 'string' && /^0x[0-9a-fA-F]{130}$/.test(value.signature), 'malformed signature');
  const escrow = value.escrow;
  insist(escrow === undefined || (escrow && typeof escrow === 'object' && Object.keys(escrow).sort().join() === 'deadline,reviewer' &&
    typeof escrow.reviewer === 'string'), 'malformed escrow payment');
  return { from: getAddress(value.from), validBefore: integer(value.validBefore, 1, Number.MAX_SAFE_INTEGER, 'validBefore'), signature: value.signature,
    jobs: value.jobs === undefined ? 1 : integer(value.jobs, 2, MAX_PREPAY_JOBS, 'prepaid jobs'),
    ...(value.deposit === undefined ? {} : { deposit: integer(value.deposit, 1, MAX_DEPOSIT, 'deposit atoms') }),
    ...(escrow === undefined ? {} : { escrow: { reviewer: getAddress(escrow.reviewer),
      deadline: integer(escrow.deadline, 1, Number.MAX_SAFE_INTEGER, 'escrow deadline') } }) };
}
export const MAX_PREPAY_JOBS = 1000;
export const MAX_DEPOSIT = 1_000_000_000;

export const ESCROW_MIN_SECONDS = 600;
export const ESCROW_MAX_SECONDS = 604_800;

// Review escrow terms of an offer (spec payment.md "Offer terms"): the ReviewEscrow contract, the verdict signers
// the seller accepts (1-16) and the longest escrow deadline it takes.
export function escrowDetails({ contract, reviewers, maxSeconds }) {
  insist(Array.isArray(reviewers) && reviewers.length >= 1 && reviewers.length <= 16, 'escrow takes 1 to 16 reviewers');
  const list = reviewers.map(r => getAddress(String(r)));
  insist(new Set(list).size === list.length, 'duplicate escrow reviewer');
  return { contract: getAddress(String(contract)), reviewers: list,
    maxSeconds: integer(maxSeconds, ESCROW_MIN_SECONDS, ESCROW_MAX_SECONDS, 'escrow maxSeconds') };
}

// Seller terms published in the signed offer:
// { scheme, chainId, token, name, version, payTo, atomsPerCredit[, prepayJobs | maxDeposit][, escrow] }.
export function paymentDetails({ chainId, token, name, version, payTo, atomsPerCredit, prepayJobs, maxDeposit, escrow }) {
  integer(atomsPerCredit, 1, 1_000_000, 'atoms per credit');
  insist(prepayJobs === undefined || maxDeposit === undefined, 'prepaid jobs are for fixed-price offers, deposits for metered ones');
  insist(escrow === undefined || maxDeposit === undefined, 'review escrow is for fixed-price offers');
  return { scheme: SCHEME, chainId: integer(chainId, 1, Number.MAX_SAFE_INTEGER, 'chain id'), token: getAddress(token),
    name, version, payTo: getAddress(payTo), atomsPerCredit,
    ...(prepayJobs === undefined ? {} : { prepayJobs: integer(prepayJobs, 2, MAX_PREPAY_JOBS, 'prepay jobs') }),
    ...(maxDeposit === undefined ? {} : { maxDeposit: integer(maxDeposit, 1, MAX_DEPOSIT, 'max deposit atoms') }),
    ...(escrow === undefined ? {} : { escrow: escrowDetails(escrow) }) };
}

function termsFor(details, price, from, validBefore, jobId, jobs = 1) {
  const atoms = price * details.atomsPerCredit * jobs;
  return { chainId: details.chainId, token: details.token, name: details.name, version: details.version,
    from, to: details.payTo, atoms, validAfter: 0, validBefore, jobId };
}

// Seller hook for startNode({ payment }). The journal's unique job and nonce columns refuse a replay
// even across restarts; a refused authorization runs nothing.
export function sellerPayment({ details, journal, now = clock }) {
  // Review escrow (#48): one job, paid into details.escrow.contract with nonce = escrow id. The seller refuses a
  // reviewer it did not list and a deadline outside now + 600 ... now + maxSeconds, before running anything.
  async function authorizeEscrow({ jobId, offer, decoded: { from, validBefore, signature, jobs, escrow } }) {
    insist(details.escrow, 'this offer takes no review escrow');
    insist(jobs === 1, 'an escrow payment pays one job');
    insist(details.escrow.reviewers.includes(escrow.reviewer), 'escrow reviewer not accepted by this seller');
    const t = now();
    insist(escrow.deadline >= t + ESCROW_MIN_SECONDS && escrow.deadline <= t + details.escrow.maxSeconds, 'escrow deadline outside the offer terms');
    insist(validBefore <= now() + 2 * WINDOW, 'authorization valid for too long');
    const terms = termsFor(details, offer.body.terms.price, from, validBefore, jobId);
    const nonce = escrowIdOf(escrowTerms({ token: details.token, buyer: from, seller: details.payTo, reviewer: escrow.reviewer,
      value: terms.atoms, deadline: escrow.deadline, jobId }));
    await checkAuthorization({ ...terms, to: details.escrow.contract, nonce }, signature, now());
    insist(!journal.get(jobId) && !journal.spendOf(jobId), 'job already paid');
    journal.sign({ jobId, chainId: details.chainId, token: details.token, payer: from, payee: details.payTo,
      atoms: terms.atoms, validBefore, signature, escrow: { contract: details.escrow.contract, ...escrow } });
    return undefined;
  }
  return {
    details,
    async authorize({ job, jobId, offer, header }) {
      const decoded = decodeHeader(header);
      const price = offer.body.terms.price * details.atomsPerCredit;
      const where = { chainId: details.chainId, token: details.token, payee: details.payTo };
      if (decoded.credit) {
        insist(details.prepayJobs !== undefined && job?.publicKey, 'this offer takes no prepaid credit');
        insist(!journal.get(jobId) && !journal.spendOf(jobId), 'job already paid');
        journal.spend({ jobId, buyer: job.publicKey, atoms: price, ...where });
        return { credit: journal.balance({ buyer: job.publicKey, jobId, ...where }) };
      }
      const { from, validBefore, signature, jobs } = decoded;
      insist(decoded.deposit === undefined, 'deposits are for metered offers');
      if (decoded.escrow) return authorizeEscrow({ jobId, offer, decoded });
      insist(jobs === 1 || (details.prepayJobs !== undefined && jobs <= details.prepayJobs && job?.publicKey), 'prepaid job count not offered');
      insist(validBefore <= now() + 2 * WINDOW, 'authorization valid for too long');
      const terms = termsFor(details, offer.body.terms.price, from, validBefore, jobId, jobs);
      await checkAuthorization(terms, signature, now());
      insist(!journal.get(jobId) && !journal.spendOf(jobId), 'job already paid');
      journal.sign({ jobId, chainId: details.chainId, token: details.token, payer: from, payee: details.payTo,
        atoms: terms.atoms, validBefore, signature });
      // The prepaying job is the first draw on its own balance; the rest becomes usable once it is delivered.
      if (jobs > 1) journal.prepay({ jobId, buyer: job.publicKey, atoms: price });
      // The seller reports the buyer key's balance on every job of a batching offer, so a lost or stale
      // credit file heals on the next job (any stranded credit counts again).
      return details.prepayJobs !== undefined && job?.publicKey ? { credit: journal.balance({ buyer: job.publicKey, jobId, ...where }) } : undefined;
    },
    async delivered({ jobId, receiptId }) {
      // An escrow row is opened on chain only from here on (settle.mjs): never for an undelivered job.
      if (journal.get(jobId)) journal.advance(jobId, 'delivered', { receipt_id: receiptId });
      if (journal.spendOf(jobId)) journal.spent(jobId);
    },
    // A job that was authorized but not delivered gives its credit back (an exact row simply stays unsubmitted).
    async released({ jobId }) { journal.release(jobId); },
  };
}

// Seller hook for metered offers (startNode({ per, payment }) or a paid tunnel): a deposit or the buyer key's
// remaining deposit is the job's limit in credits; delivered spends exactly the receipt's charge.
export function sellerMeteredPayment({ details, journal, now = clock }) {
  insist(details.maxDeposit !== undefined && details.prepayJobs === undefined, 'metered payment needs maxDeposit terms');
  const where = { chainId: details.chainId, token: details.token, payee: details.payTo };
  return {
    details, metered: true,
    async authorize({ job, jobId, offer, header }) {
      insist(job?.publicKey, 'metered payment needs a buyer key');
      const decoded = decodeHeader(header);
      const minAtoms = offer.body.terms.price * details.atomsPerCredit;
      insist(!journal.get(jobId) && !journal.spendOf(jobId), 'job already paid');
      let atoms;
      if (decoded.credit) atoms = journal.reserveAll({ jobId, buyer: job.publicKey, minAtoms, ...where });
      else {
        const { from, validBefore, signature, deposit } = decoded;
        insist(deposit !== undefined && deposit >= minAtoms && deposit <= details.maxDeposit, 'deposit outside the offer terms');
        insist(validBefore <= now() + 2 * WINDOW, 'authorization valid for too long');
        const terms = { chainId: details.chainId, token: details.token, name: details.name, version: details.version,
          from, to: details.payTo, atoms: deposit, validAfter: 0, validBefore, jobId };
        await checkAuthorization(terms, signature, now());
        journal.sign({ jobId, chainId: details.chainId, token: details.token, payer: from, payee: details.payTo,
          atoms: deposit, validBefore, signature });
        journal.prepay({ jobId, buyer: job.publicKey, atoms: deposit });
        atoms = deposit;
      }
      return { limit: Math.floor(atoms / details.atomsPerCredit), credit: atoms };
    },
    async delivered({ jobId, receiptId, charged }) {
      if (journal.get(jobId)?.state === 'signed') journal.advance(jobId, 'delivered', { receipt_id: receiptId });
      journal.settle(jobId, charged * details.atomsPerCredit);
    },
    async released({ jobId }) { journal.release(jobId); },
  };
}

// Buyer side for metered offers: spends the deposit it knows of while it covers one unit, else signs a new deposit
// of `deposit` atoms. pay.outcome(jobId, ok, reported, charged) keeps the local balance: what the seller held for
// the job minus the receipt's charge; a failed job drops it (the next job deposits again, nothing is paid twice).
export function buyerMeteredPayment({ account, chainId, token, deposit, credit = new Map(), now = clock }) {
  integer(deposit, 1, MAX_DEPOSIT, 'deposit atoms');
  const open = new Map();
  const pay = async (offer, job, jobId) => {
    const d = offer.body.details.payment;
    insist(d?.scheme === SCHEME, 'unsupported payment scheme');
    insist(d.maxDeposit !== undefined, 'this offer has a fixed price per job: pay it with --pay-max ATOMS, not --pay-deposit');
    const details = paymentDetails(d);
    insist(details.chainId === chainId && details.token === getAddress(token), 'offer asks for a different chain or token');
    const unit = offer.body.terms.price * details.atomsPerCredit;
    const key = [offer.publicKey, details.payTo, details.token, details.chainId, job.publicKey].join('|');
    const left = credit.get(key) ?? 0;
    if (left >= unit) { open.set(jobId, { key, held: left, apc: details.atomsPerCredit }); return encodeHeader({ credit: true }); }
    const atoms = Math.min(deposit, details.maxDeposit);
    insist(atoms >= unit, 'deposit is below one unit of this offer');
    open.set(jobId, { key, held: atoms, apc: details.atomsPerCredit });
    const validBefore = now() + WINDOW;
    const signature = await account.signTypedData(typedAuthorization({ chainId, token: details.token, name: details.name,
      version: details.version, from: account.address, to: details.payTo, atoms, validAfter: 0, validBefore, jobId }));
    return encodeHeader({ from: account.address, validBefore, signature, deposit: atoms });
  };
  pay.outcome = (jobId, ok, reported, charged) => {
    const entry = open.get(jobId);
    open.delete(jobId);
    if (!entry) return;
    const held = Number.isSafeInteger(reported) && reported >= 0 && reported <= MAX_DEPOSIT ? reported : entry.held;
    if (ok && Number.isSafeInteger(charged) && charged >= 0 && charged * entry.apc <= held) credit.set(entry.key, held - charged * entry.apc);
    else credit.delete(entry.key);
  };
  return pay;
}

// Buyer side for requestJob(..., pay). Pays only the expected chain and token and never above maxAtoms per job.
// With batch n > 1 and a credit store ({ get, set, delete } by key), it prepays up to n jobs in one authorization
// when the offer allows it, then spends that credit; any failed job drops the credit it knew of (at most n-1 jobs).
export function buyerPayment({ account, chainId, token, maxAtoms, batch = 1, credit, now = clock }) {
  integer(maxAtoms, 1, 1_000_000_000, 'max payment atoms');
  integer(batch, 1, MAX_PREPAY_JOBS, 'payment batch');
  insist(batch === 1 || credit, 'batched payment needs a credit store');
  const open = new Map(); // jobId -> credit key, until the job's outcome is known
  const pay = async (offer, job, jobId) => {
    const d = offer.body.details.payment;
    insist(d?.scheme === SCHEME, 'unsupported payment scheme');
    // Metered offers, subscriptions included (per period), take deposits; say so before signing anything.
    insist(d.maxDeposit === undefined, 'this offer is metered (per ' + offer.body.terms.per + '): pay it with --pay-deposit ATOMS, not --pay-max');
    const details = paymentDetails(d);
    insist(details.chainId === chainId && details.token === getAddress(token), 'offer asks for a different chain or token');
    const price = offer.body.terms.price * details.atomsPerCredit;
    insist(price <= maxAtoms, 'offer price exceeds the payment ceiling');
    const jobs = Math.min(batch, details.prepayJobs ?? 1);
    const key = [offer.publicKey, details.payTo, details.token, details.chainId, job.publicKey].join('|');
    if (jobs > 1) {
      const left = credit.get(key) ?? 0;
      open.set(jobId, key);
      if (left >= price) { credit.set(key, left - price); return encodeHeader({ credit: true }); }
      credit.set(key, (jobs - 1) * price); // dropped again if this job fails
    }
    const validBefore = now() + WINDOW;
    const terms = termsFor(details, offer.body.terms.price, account.address, validBefore, jobId, jobs);
    const signature = await account.signTypedData(typedAuthorization(terms));
    return encodeHeader({ from: account.address, validBefore, signature, ...(jobs > 1 ? { jobs } : {}) });
  };
  // On delivery the seller's reported balance replaces the local guess (a lost credit file heals itself);
  // a failed job drops the local credit instead.
  pay.outcome = (jobId, ok, reported) => {
    const key = open.get(jobId);
    open.delete(jobId);
    if (key === undefined) return;
    if (!ok) credit.delete(key);
    else if (Number.isSafeInteger(reported) && reported >= 0 && reported <= maxAtoms * MAX_PREPAY_JOBS) credit.set(key, reported);
  };
  return pay;
}

// Buyer: pays one job into the offer's review escrow (#48) for the given reviewer, deadline `seconds` from now.
// The money moves only once the seller opens the escrow after delivery; the reviewer's verdict then releases or refunds it.
// onEscrow(terms) gets { chainId, contract, token, buyer, seller, value, deadline } of each escrow it pays into: the
// review input a verdict-signing reviewer needs (see reviewInput in src/review-service.mjs).
export function buyerEscrowPayment({ account, chainId, token, maxAtoms, reviewer, seconds, now = clock, onEscrow = () => {} }) {
  integer(maxAtoms, 1, 1_000_000_000, 'max payment atoms');
  integer(seconds, ESCROW_MIN_SECONDS + 60, ESCROW_MAX_SECONDS, 'escrow seconds');
  return async (offer, job, jobId) => {
    const d = offer.body.details.payment;
    insist(d?.scheme === SCHEME && d.escrow !== undefined, 'this offer takes no review escrow');
    const details = paymentDetails(d);
    insist(details.chainId === chainId && details.token === getAddress(token), 'offer asks for a different chain or token');
    insist(details.escrow.reviewers.includes(getAddress(reviewer)), 'the seller does not accept this reviewer');
    insist(seconds <= details.escrow.maxSeconds, 'escrow deadline is longer than the seller takes');
    const price = offer.body.terms.price * details.atomsPerCredit;
    insist(price <= maxAtoms, 'offer price exceeds the payment ceiling');
    const validBefore = now() + WINDOW, deadline = now() + seconds;
    const terms = termsFor(details, offer.body.terms.price, account.address, validBefore, jobId);
    const nonce = escrowIdOf(escrowTerms({ token: details.token, buyer: account.address, seller: details.payTo, reviewer,
      value: price, deadline, jobId }));
    const signature = await account.signTypedData(typedAuthorization({ ...terms, to: details.escrow.contract, nonce }));
    onEscrow({ chainId, contract: details.escrow.contract, token: details.token, buyer: account.address, seller: details.payTo,
      value: price, deadline });
    return encodeHeader({ from: account.address, validBefore, signature, escrow: { reviewer: getAddress(reviewer), deadline } });
  };
}

// Credit store kept in a small JSON file, so one-shot `buy --pay-batch` runs share prepaid credit.
export function fileCredit(file, { readFileSync, writeFileSync, existsSync }) {
  const load = () => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const save = data => writeFileSync(file, JSON.stringify(data) + '\n', { mode: 0o600 });
  return {
    get: key => load()[key],
    set: (key, value) => { const data = load(); data[key] = value; save(data); },
    delete: key => { const data = load(); delete data[key]; save(data); },
  };
}
