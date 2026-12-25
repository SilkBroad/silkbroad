// Seller-side settlement for `serve --pay ... --pay-rpc URL`: submits each delivered job's
// EIP-3009 authorization and records it as finalized only once the transfer sits in a finalized,
// canonical block on every RPC given. Non-blocking: each tick moves rows forward as far as the
// chain allows, so a restarted seller resumes from the journal without signing or sending twice.
import { createPublicClient, createWalletClient, getAddress, http, parseEventLogs, parseSignature } from 'viem';
import { setTimeout as sleep } from 'node:timers/promises';
import { insist } from '../../src/protocol.mjs';
import { ESCROW_ABI, TOKEN_ABI } from './exact.mjs';

export function chainClients({ chainId, rpc, rpc2, account }) {
  const chain = { id: chainId, name: 'chain ' + chainId, nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } } };
  return {
    pub: createPublicClient({ chain, transport: http(rpc) }),
    others: rpc2 ? [createPublicClient({ chain, transport: http(rpc2) })] : [],
    wallet: createWalletClient({ account, chain, transport: http(rpc) }),
  };
}

// Runs fn over items with at most `limit` calls in flight; results keep the input order.
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// domain { name, version } (mainnet): checked against the token's own name() and version() before the first
// submission, so a wrong EIP-712 domain fails loudly instead of every authorization reverting.
// payee: a second payTo whose rows this settler submits besides the submitting wallet's own (a channel split).
export function settler({ journal, account, chainId, token, pub, others = [], wallet, log = () => {}, concurrency = 32, domain, payee = account.address }) {
  const address = getAddress(token);
  const clients = [pub, ...others];
  const read = (functionName, args, extra = {}) => pub.readContract({ address, abi: TOKEN_ABI, functionName, args, ...extra });
  const receipts = new Map(); // tx hash -> receipt; a receipt in a block above the finalized head needs no RPC call
  let checked = false;
  const fail = (row, error) => log('payment-error', { jobId: row.job_id, error: String(error.shortMessage ?? error.message) });

  // An escrow row (#48) opens the review escrow instead: the contract pulls the payment in with the same authorization.
  function request(row) {
    const { v, r, s } = parseSignature(row.signature);
    const escrow = journal.escrowOf(row.job_id);
    if (escrow) return { address: escrow.contract, abi: ESCROW_ABI, functionName: 'open', account, args: [
      { token: address, buyer: row.payer, seller: row.payee, reviewer: escrow.reviewer, value: BigInt(row.atoms),
        deadline: BigInt(escrow.deadline), jobId: '0x' + row.job_id },
      { validAfter: 0n, validBefore: BigInt(row.valid_before), v: Number(v), r, s }] };
    return { address, abi: TOKEN_ABI, functionName: 'transferWithAuthorization', account,
      args: [row.payer, row.payee, BigInt(row.atoms), BigInt(journal.validAfterOf(row.job_id)), BigInt(row.valid_before), row.nonce, Number(v), r, s] };
  }

  // Checks run concurrently; sends get explicit nonces from one count per tick so they can go out together.
  async function submitAll(rows) {
    const ready = (await pool(rows, concurrency, async row => {
      try {
        // A used nonce with no recorded transaction means someone else submitted it, or we crashed between
        // send and journal write. Never re-sign; the next tick cannot fix this either.
        // Both checks go out together: one RPC round trip per row instead of two (#264).
        const [used, simulated] = await Promise.all([read('authorizationState', [row.payer, row.nonce]),
          pub.simulateContract(request(row)).then(() => null, error => error)]);
        insist(!used, 'authorization already used on chain but no transaction recorded; reconcile manually');
        if (simulated) throw simulated;
        return row;
      } catch (error) { fail(row, error); }
    })).filter(Boolean);
    if (!ready.length) return;
    const first = await pub.getTransactionCount({ address: account.address, blockTag: 'pending' });
    await pool(ready, concurrency, async (row, i) => {
      try {
        const hash = await wallet.writeContract({ ...request(row), nonce: first + i });
        journal.advance(row.job_id, 'submitted', { tx_hash: hash });
        log('payment-submitted', { jobId: row.job_id, tx: hash });
      } catch (error) { fail(row, error); }
    });
  }

  // Finalizes the row if its transfer sits in a finalized canonical block on every RPC; otherwise waits.
  async function finalize(row, head, blockHashes) {
    let receipt = receipts.get(row.tx_hash);
    if (receipt && receipt.blockNumber > head) return;
    if (!receipt) {
      try { receipt = await pub.getTransactionReceipt({ hash: row.tx_hash }); } catch { return; }
      insist(receipt.status === 'success', 'payment transaction reverted: ' + row.tx_hash);
      receipts.set(row.tx_hash, receipt);
      if (receipt.blockNumber > head) return;
    }
    for (const [i, client] of clients.entries()) {
      const key = i + ':' + receipt.blockNumber;
      if (!blockHashes.has(key)) blockHashes.set(key, client.getBlock({ blockNumber: receipt.blockNumber }).then(b => b.hash));
      if (await blockHashes.get(key) !== receipt.blockHash) {
        receipts.delete(row.tx_hash); // reorged: fetch the receipt again next tick
        insist(false, 'receipt block is not canonical');
      }
    }
    const transfers = parseEventLogs({ abi: TOKEN_ABI, eventName: 'Transfer', logs: receipt.logs })
      .filter(l => getAddress(l.address) === address);
    const to = journal.escrowOf(row.job_id)?.contract ?? row.payee;
    insist(transfers.length === 1 && transfers[0].args.from === row.payer && transfers[0].args.to === to &&
      transfers[0].args.value === BigInt(row.atoms), 'transaction did not make exactly the expected transfer');
    insist(await read('authorizationState', [row.payer, row.nonce]), 'authorization not consumed');
    journal.advance(row.job_id, 'finalized', { block_number: Number(receipt.blockNumber), block_hash: receipt.blockHash });
    receipts.delete(row.tx_hash);
    log('payment-finalized', { jobId: row.job_id, tx: row.tx_hash, block: Number(receipt.blockNumber) });
  }

  async function check() {
    if (checked) return;
    for (const client of clients) insist(await client.getChainId() === chainId, 'RPC reports a different chain');
    if (domain) {
      const [name, version] = await Promise.all([read('name', []), read('version', [])]);
      insist(name === domain.name && version === domain.version,
        `token EIP-712 domain on chain is ${name}/${version}, expected ${domain.name}/${domain.version}`);
    }
    checked = true;
  }

  // Waits for a successful receipt whose only token transfer is exactly from -> to of value atoms (not finality).
  async function landed(hash, { from, to, atoms }, { timeoutMs, pollMs }) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      let receipt;
      try { receipt = await pub.getTransactionReceipt({ hash }); } catch { receipt = undefined; }
      if (receipt) {
        insist(receipt.status === 'success', 'transaction reverted: ' + hash);
        const transfers = parseEventLogs({ abi: TOKEN_ABI, eventName: 'Transfer', logs: receipt.logs }).filter(l => getAddress(l.address) === address);
        insist(transfers.length === 1 && transfers[0].args.from === from && transfers[0].args.to === to &&
          transfers[0].args.value === BigInt(atoms), 'transaction did not make exactly the expected transfer: ' + hash);
        return receipt;
      }
      insist(Date.now() < end, 'no receipt in time for ' + hash);
      await sleep(pollMs);
    }
  }

  // Resale without float: sends one at a time, so the wallet's nonces never collide between these sends.
  let queue = Promise.resolve();
  const serial = fn => { const next = queue.then(fn, fn); queue = next.catch(() => {}); return next; };
  const prepaid = new Map(); // jobId -> tx hash of a payment settled before delivery

  async function tick() {
    await check();
    // signed = not delivered (yet, or ever): never charge for it.
    const mine = journal.pending().filter(row => row.state !== 'signed' &&
      (row.payee === payee || row.payee === account.address) && row.token === address && row.chain_id === chainId);
    const submitted = mine.filter(row => row.state === 'submitted');
    if (submitted.length) {
      // One finalized-head read per RPC per tick; a row counts only once every RPC has finalized its block.
      const heads = await Promise.all(clients.map(c => c.getBlock({ blockTag: 'finalized' })));
      const head = heads.reduce((low, h) => h.number < low ? h.number : low, heads[0].number);
      const blockHashes = new Map();
      await pool(submitted, concurrency, row => finalize(row, head, blockHashes).catch(error => fail(row, error)));
    }
    // Newly submitted rows wait for the next tick: their blocks cannot be finalized yet.
    await submitAll(mine.filter(row => row.state === 'delivered'));
  }

  // Settles one authorized, undelivered exact job now and waits for its receipt, so the money is ours before we
  // spend on the job (e.g. pay an upstream). delivered() then records it as submitted; tick() finalizes it.
  function settleNow(jobId, { timeoutMs = 120_000, pollMs = 1000 } = {}) {
    return serial(async () => {
      await check();
      const row = journal.get(jobId);
      insist(row && row.state === 'signed' && !journal.escrowOf(jobId) && (row.payee === payee || row.payee === account.address) &&
        row.token === address && row.chain_id === chainId && !prepaid.has(jobId), 'no unsettled payment for this job');
      const [used, simulated] = await Promise.all([read('authorizationState', [row.payer, row.nonce]),
        pub.simulateContract(request(row)).then(() => null, error => error)]);
      insist(!used, 'authorization already used on chain');
      if (simulated) throw simulated;
      const hash = await wallet.writeContract(request(row));
      prepaid.set(jobId, hash);
      log('payment-submitted', { jobId, tx: hash, early: true });
      try { await landed(hash, { from: row.payer, to: row.payee, atoms: row.atoms }, { timeoutMs, pollMs }); }
      catch (error) { prepaid.delete(jobId); throw error; }
      return hash;
    });
  }

  // After settleNow: the job was delivered, so the early transaction becomes the row's submitted transfer.
  function delivered(jobId) {
    const hash = prepaid.get(jobId);
    if (hash === undefined) return false;
    journal.advance(jobId, 'submitted', { tx_hash: hash });
    prepaid.delete(jobId);
    return true;
  }

  // After settleNow: the job was not delivered, so the buyer gets the same amount back from our wallet.
  function refund(jobId, { timeoutMs = 120_000, pollMs = 1000 } = {}) {
    return serial(async () => {
      const paid = prepaid.get(jobId);
      if (paid === undefined) return undefined;
      prepaid.delete(jobId);
      const row = journal.get(jobId);
      const hash = await wallet.writeContract({ address, abi: TOKEN_ABI, functionName: 'transfer', account, args: [row.payer, BigInt(row.atoms)] });
      log('payment-refunded', { jobId, tx: hash, paid, to: row.payer, atoms: row.atoms });
      await landed(hash, { from: account.address, to: row.payer, atoms: row.atoms }, { timeoutMs, pollMs });
      return hash;
    });
  }

  let timer, running;
  return {
    tick,
    settleNow,
    delivered,
    refund,
    start(intervalMs = 15_000) {
      const loop = async () => {
        running = tick().catch(error => log('payment-error', { error: String(error.shortMessage ?? error.message) }));
        await running;
        if (timer !== null) timer = setTimeout(loop, intervalMs);
      };
      timer = setTimeout(loop, 0);
    },
    async stop() { clearTimeout(timer); timer = null; await running; },
  };
}
