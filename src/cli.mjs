#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createReadStream, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { MAX_BATCH_INPUT, runBatch } from './agent.mjs';
import { buy, buyService, offerCatalog } from './buyer.mjs';
import { earnings, journalEscrows } from './earnings.mjs';
import { digestService, DIGEST_SERVICE, MAX_TEXT } from './digest-service.mjs';
import { MAX_OUTPUT, mock } from './inference.mjs';
import { serviceTarget } from './services.mjs';
import {
  createLocalPolicy, createReport, createTrustList, MAX_ATTESTATIONS, MAX_REPORTER_FILTER, MAX_REPORTS, MAX_REPORTS_PER_RELAY, MAX_TRUST_LIST_TTL, MAX_TRUST_LISTS, rankListings, REASONS, trustedReporters,
} from './moderation.mjs';
import { findConnectorPackage, fromAdapter, isConnectorPackage, loadConnector, resolveConnectorPackage, toAdapter } from './connectors.mjs';
import { connectConnector, spawnConnector } from './connector-process.mjs';
import { MAX_OUTPUT_CEILING, MAX_PROMPT_CEILING, mockUpTo } from './limits.mjs';
import { offerPrice, parseMargin, parseRates } from './upstream-pricing.mjs';
import { peerSource } from './peer-source.mjs';
import { startNode, MAX_EXTRA_OFFERS, MAX_PEERS } from './node.mjs';
import { GRANT_KEY_FIELD, grantKeyPair, openGrant } from './grants.mjs';
import { MAX_PERIOD } from './passes.mjs';
import { createMcpServer, serveStdio } from './mcp.mjs';
import { catalogSource, DEFAULT_X402_CATALOG } from './x402-catalog.mjs';
import { buyReview, reviewService } from './review-service.mjs';
import { claimBook, createClaim, createResolution, sendClaim } from './claims.mjs';
import { canonical, checkListing, createKey, decode, envelopeID, insist, integer, loadKey, MAX_CREDITS, MAX_JOB_SECONDS, MAX_MESSAGE, MAX_PASS_JOBS, parsePeer, publicID, publicKey, serviceID, sha256 } from './protocol.mjs';
import { CATALOG, LOCAL_REFERRALS, LOCAL_REPORTS, LOCAL_TRUST_LISTS, getJSON, readBytes, PUBLIC_CA } from './transport.mjs';
import { attestOutput, checkAttestation, METHOD } from './verification.mjs';
import { SpendLimits } from './spend-limits.mjs';
import { ENTRY_NODES } from './entry-nodes.mjs';
import { readMarket, searchOffers, startAnnouncing } from './market.mjs';
const MAX_EVIDENCE = 16 * 1024 * 1024;

const usage = `SilkBroad local prototype (no money; use only on a trusted machine)
  silkbroad keygen --out FILE
  silkbroad wallet --out FILE   # new Base (EVM) key for --pay-wallet, mode 0600; prints only its address
  silkbroad id --key FILE
  silkbroad x402 --offer CREDITS (--connector PACKAGE | --connector-cmd "CMD ARGS" | --connector-url URL) --pay NET --pay-token ADDR
                 --pay-wallet EVMKEY --pay-journal FILE [--pay-mainnet] [--pay-rpc URL [--pay-rpc2 URL]] [--bind HOST:PORT]
                 [--public-url https://HOST] [--description TEXT] [--x402-input-schema JSON] [--x402-output-schema JSON]
                 [--x402-input-example JSON] [--facilitator cdp|https://URL] [--channel ADDR --channel-bps N]
  silkbroad serve --key FILE --bind IPV4:PORT [--public-url https://HOST:PORT] [--offer SIM_PRICE] [--ollama-model MODEL:TAG [--ollama-port PORT]]
                  [--source-from KEY@URL --source-cap SIM_CAP]
                  [--upstream-openai URL --upstream-model MODEL --upstream-key-file FILE
                   [--upstream-cost IN,OUT --margin PCT]]
                  [--bid PUBLIC_NEED --bid-max SIM_CAP [--bid-service SERVICE --bid-model MODEL:TAG]] [--peer KEY@URL]...
                  [--peer-transport | --no-peer-transport] [--peer-transport-buyer KEY... --gossip-peer KEY[@ROUTE]... --gossip-open --peer-transport-ws PORT --announce-route ADDR... --relay all|trusted|own --accept all|trusted --trust-reporter KEY... --trust-curator KEY...] [--max-concurrent N] [--capacity N|unlimited] [--max-seconds N] [--per PER [--step S] | --per period --period S [--pass-jobs N]] [--max-prompt-bytes N] [--max-output-bytes N]
                  [--open-admission [--key-rate N] [--ip-rate N]] [--connector FILE|PACKAGE [--connector-config FILE] | --connector-cmd "CMD ARGS" | --connector-url URL]
                  [--resell-x402 URL --resell-service SERVICE --resell-wallet EVMKEY --resell-max ATOMS [--resell-method POST|GET]]  # resell an x402 endpoint
                  [--resell-catalog FILE.json --resell-wallet EVMKEY]  # more offers: one per resold x402 endpoint
                  [--connector-offers FILE.json|URL] [--pay-settle-first]  # more offers: [{ url, offer }] HTTP connectors (e.g. x402 resale ladder)
                  [--tunnel-allow HOST:PORT... | a tunnel connector] [--tunnel-price N [--tunnel-per unit:byte|unit:kib|unit:mib]]  # with --peer-transport-buyer
                  [--announce entry|URL]... [--description TEXT] [--example JSON]  # list this seller in market directories (docs/SELL.md)
                  [--market-directory [--market-deny KEY|HOST]...]  # list announced sellers on GET /v1/market (--gossip-open does too)
  silkbroad earnings --pay-journal FILE [--pay-rpc URL]  # seller's realized test-token earnings (finalized minus prepaid credit owed)
  silkbroad channel-split --seller ADDR --channel ADDR --channel-bps N [--pay NET --pay-token ADDR --pay-wallet EVMKEY --pay-rpc URL
                 [--min-atoms N]]  # the payment split of a sales channel; with --pay..., pays out what it holds (test networks)
  silkbroad escrow-settle --verdict FILE --pay-wallet EVMKEY --pay-rpc URL [--wait-open S] [--refund-expired]  # settle a review escrow (#48)
  silkbroad report --key FILE --subject-type peer|listing --subject ID --reason abuse|fraud|prohibited-service|spam|low-quality
  silkbroad report --key FILE --reason overcharged --receipt FILE   # disputed receipt (one saved buy receipt line) as evidence
  silkbroad trust-list --key FILE --trust KEY... [--ttl-days N]   # signed list of reporter keys you vouch for
  silkbroad list --node http://127.0.0.1:PORT
  silkbroad list --market entry|URL [--query TEXT]   # offers of every seller a market directory lists
  silkbroad discover --node URL             # signed listing leads; not trusted peers
  silkbroad buy --node http://127.0.0.1:PORT --key FILE --peer KEY@URL --cap SIM_CAP (--prompt TEXT | --prompt-stdin)
                [--service inference/ollama-v1 --model MODEL:TAG] [--preflight] [--peer-route MULTIADDR | --no-peer-transport]
                [--review-with KEY@URL... --review-cap SIM_CAP [--attestation-out FILE]]
  silkbroad buy --node URL --key FILE --peer KEY@URL --cap SIM_CAP --service SERVICE --input JSON [--grant-out FILE] [--peer-route MULTIADDR]
                [--session --max-steps N] [--subscribe --pass-out FILE | --pass FILE]
                [--spend-journal FILE [--daily-cap N] [--seller-daily-cap N]]   # also with --prompt; UTC days
                [--job-out FILE] [--review-with KEY@URL... --review-cap SIM_CAP [--attestation-out FILE]]
                # any connector's service; --grant-out buys side delivery and saves the sealed access grant;
                # --session buys at most N steps of a per-second session offer and prints each signed step (libp2p too);
                # --subscribe buys a per-period subscription and saves its signed pass; --pass uses it (no payment)
  silkbroad buy --market entry|URL --seller KEY --key FILE --cap SIM_CAP --service SERVICE --input JSON [--pay ...]
                # buy from a seller found with list --market; no node and no pin needed
  silkbroad tunnel --node URL --key FILE --peer KEY@URL [--peer-route MULTIADDR] --cap SIM_CAP [--proxy-port PORT] [--pay ... --pay-deposit ATOMS]
                # local HTTP CONNECT proxy; each CONNECT is one metered tunnel job (cap each) through the seller
  silkbroad gateway --node URL --key FILE --peer KEY@URL --cap SIM_CAP [--bind 127.0.0.1:PORT] [--pass FILE]
                [--review-with KEY@URL... --review-cap SIM_CAP [--escrow-reviewer ADDR]] [--no-peer-transport]
                # OpenAI-compatible API (GET /v1/models, POST /v1/chat/completions, /v1/completions)
                # runs @silkbroad/openai-gateway (SilkBroad/connectors) over a child mcp
  silkbroad mcp [--node URL] [--x402-catalog URL] [--market entry|URL] --key FILE --peer KEY@URL --cap SIM_CAP [--pass FILE] [--review-with KEY@URL... --review-cap SIM_CAP [--escrow-reviewer ADDR]] [--no-peer-transport]
                # MCP server on stdio: list_offers, buy_inference, buy_service, post_bid, list_bids, report_seller, get_receipt
  silkbroad digest --node URL --key FILE --peer KEY@URL --cap SIM_CAP (--text TEXT | --text-stdin) [--no-peer-transport]
  silkbroad buy-batch --node URL --key FILE --peer KEY@URL --budget SIM_TOTAL --cap SIM_PER_JOB [--no-peer-transport] < prompts.json
                [--service inference/ollama-v1 --model MODEL:TAG]
  silkbroad attest --key FILE --seller KEY --receipt FILE --request JOB_FILE --output FILE
    [--method ID (--pass | --fail)] [--score 0-100] [--evidence FILE]
  silkbroad check-attestation --verifier KEY --seller KEY --receipt FILE --attestation FILE
  buy --job-out FILE saves the signed job for a reviewer; attest refuses unless request, output and seller all
  match the receipt (simulated or paid). Default method json-object-v1 computes its verdict; any other method id
  carries the reviewer's own --pass/--fail. --evidence signs only the file's SHA-256.
  buy --preflight opts into read-only checks; skips stale offers or connect-refused pinned sellers before dispatch.
  After job dispatch, buy never retries a job or switches sellers, even on failure or partial output.
  Partial output is unconfirmed without a verified receipt. Preflight is off by default.
  serve --llama-model ALIAS --llama-port PORT runs @silkbroad/connector-llama against a trusted local llama.cpp daemon;
  serve --ollama-model MODEL:TAG runs @silkbroad/connector-ollama against a trusted local Ollama daemon.
  serve --upstream-openai runs @silkbroad/connector-openai-upstream (install it where serve runs).
  serve --upstream-openai fulfills jobs from an OpenAI-compatible chat API (https, or http on loopback) and offers
  them as inference/prompt-v1; --source-from buys each job from another pinned seller (over its signed route, #197). See docs/SUPPLY.md.
  --upstream-cost IN,OUT (atoms per 1M tokens) with --margin PCT sets the offer to worst-case upstream cost plus margin.
  serve --max-concurrent N runs up to N jobs at once (default 4, max 1024); more get 429 busy.
  serve --capacity N advertises capacity in the offer (concurrent jobs, N units left to sell in the offer's unit)
    and sells at most N units, then 429 sold_out; --capacity unlimited advertises only concurrency. Change it while
    running with POST /local/capacity {"available":N|null,"concurrent":N} on loopback. See docs/CLI.md.
  serve --max-prompt-bytes N lets this offer take prompts up to N bytes (default 512, max 1 MB; mock or
  --upstream-openai only; with --upstream-cost the price covers the larger worst case).
  serve --max-output-bytes N lets this offer reply with up to N bytes (default 4096, max 64 KiB; mock or
  --upstream-openai, where max_tokens grows to N/32; with --upstream-cost the price covers it).
  serve --max-seconds N lets a job on this offer live up to N seconds (default 30, max 600) for long streams.
  serve --open-admission takes jobs from any key, not only --peer keys (paid offers still need payment);
    each key may submit --key-rate jobs/s (default 10), each IP --ip-rate requests/s (default 200); more get 429.
  serve --review-service sells reviews (service review/attestation-v1, demo method json-object-v1); requires --offer.
    --verdict-key FILE (test-only EVM key) also signs review-escrow verdicts; needs npm ci in integration/testnet-payment.
    --verdict-rpc URL also submits each verdict to the escrow once it opens (the verdict key pays gas), so a passed
    seller is paid even if the buyer never runs escrow-settle.
  buy --review-with KEY@URL buys a review of the job from that pinned reviewer as its own job (paid like any job,
  with the same --pay settings), checks the attestation and prints it last; --attestation-out saves it for --attestation.
  It works on --session and --subscribe/--pass buys too, reviewing their metered receipt.
  gateway/mcp --review-with buy that review after every completion and return it under silkbroad.review / review.
  serve --digest-service offers the non-inference UTF-8 SHA-256 service; requires --offer.
  serve --referrals enables bounded, opt-in listing referrals; never auto-dials leads. With --referrals, repeated
  --share-report FILE shares signed reports with neighbors, and the node keeps signed reports its neighbors share.
  serve starts the libp2p peer transport by default when integration/peer-transport is installed (npm ci there), and stays
  HTTP-only when it is not; --no-peer-transport turns it off, --peer-transport makes it required. With no libp2p peers
  given, the node joins as an open gossip peer (as --gossip-open) on loopback and prints its route.
  serve --peer-transport also accepts signed jobs over libp2p from each pinned --peer-transport-buyer and prints its
  route; buy --peer-route sends the job over that route instead of HTTP (one route, no fallback). serve --peer-transport
  --gossip-peer KEY[@ROUTE] gossips signed listings with that libp2p peer (dialing ROUTE if given; --gossip-peer entry joins
  every known public entry point in src/entry-nodes.mjs): it announces its own
  listings and adds every valid gossiped one to its /local/catalog, so list/buy see sellers beyond direct --peer pins. Signed
  reports gossip on their own topic: --share-report files are announced, gossiped reports reach /local/reports (--node-reports);
  so do trust lists: --share-trust-list FILE is announced, gossiped lists reach /local/trust-lists (--node-trust-lists). Both need
  npm ci in integration/peer-transport. --gossip-open also lets unpinned peers dial in to gossip (never to send jobs;
  up to 64), so the node can act as an open gossip hub (it then needs no --offer or --bid; deploy/k3s runs one). --peer-transport-ws PORT also listens for libp2p over WebSocket
  on 127.0.0.1:PORT; behind a TLS tunnel peers reach it as /dns4/HOST/tcp/443/wss/p2p/ID (routes may name that form).
  serve --offer N --open-admission with the peer transport signs its libp2p routes into the offer (details.routes) and takes
  libp2p jobs from any buyer; repeated --announce-route ADDR (ending in /p2p/<own peer ID>, up to 4) replaces the default
  loopback routes, e.g. the public /dns4/HOST/tcp/443/wss form. A prompt buy then dials the first such route by default when the
  package is installed (prints a peer-route line; mcp buy_inference, gateway completions, buy-batch receipts and digest do the same and carry route); it uses HTTP when the route is unreachable, the offer has none, with
  --no-peer-transport. Sessions and subscription passes (--subscribe, --pass) take the route too. With --tunnel-price the tunnel
  offer signs the same routes and takes tunnels from any buyer; tunnel then dials its first route unless given --peer-route.
  Nobody must relay others' messages: serve --relay trusted forwards (gossip, sync, --referrals) only trusted signers' records, --relay
  own only its own; --accept trusted keeps nothing from unknown signers. Trusted = pinned peers (--peer too), --trust-reporter KEY, and keys
  on live trust lists by --trust-curator KEY (gossiped) or on the node's own --share-trust-list. Default: --relay all --accept all.
  serve --pay base-sepolia --pay-token ADDR --pay-wallet EVMKEY --pay-journal FILE charges each job in the SilkBroad test
  token (1000 atoms per credit); buy --pay base-sepolia --pay-token ADDR --pay-wallet EVMKEY --pay-max ATOMS signs one
  EIP-3009 authorization bound to the job. Seller verifies and journals it before running the job. With serve
  --pay-rpc URL [--pay-rpc2 URL] the seller submits delivered jobs on chain and records them once finalized, resuming
  from the journal after a restart. Needs npm ci in integration/testnet-payment. --pay base --pay-token
  0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 --pay-mainnet pays real Base mainnet USDC (no review escrows there).
  serve and x402 --channel ADDR --channel-bps N (1-1000) advertise a payment split as payTo, so a sales channel gets N/10000 of each
  payment and the seller the rest; test networks only, no channel charges a fee today (docs/CHANNEL-FEES.md).
  x402 sells one connector as a plain x402 HTTP endpoint (POST /SERVICE, GET/HEAD answer the 402; exact requirements, PAYMENT-SIGNATURE
  or X-PAYMENT pays one call of --offer credits); the seller checks and settles the authorization itself by default.
  --facilitator cdp (key in CDP_API_KEY_ID/CDP_API_KEY_SECRET env) or URL verifies each payment there and settles it
  before the output is sent; the 402 carries the Bazaar discovery extension (--x402-input-example JSON: a sample body).
  GET /openapi.json describes it for x402 directories (x402scan); --x402-input-schema/--x402-output-schema JSON add body schemas.
  Batching: serve --pay-batch K lets a buyer prepay up to K jobs in one authorization (one on-chain transfer);
  buy --pay-batch N --pay-credit FILE prepays N jobs when needed and spends the credit kept in FILE on later buys.
  gateway and mcp take the same --pay, --pay-token, --pay-wallet, --pay-max and optional --pay-batch/--pay-credit,
  and the same --spend-journal FILE --daily-cap N --seller-daily-cap N.
  Metered offers (serve --per, paid tunnels) take deposits: the buyer gives --pay-deposit ATOMS instead of --pay-max
  (optional --pay-credit FILE keeps the balance between runs); each job may use the remaining deposit and spends only
  its receipt's charge. serve --pay-deposit-max ATOMS caps a deposit (default 1000000). tunnel takes the same --pay flags.
  Review escrow: serve --escrow CONTRACT --escrow-reviewer ADDR [--escrow-max-seconds S] also takes payments into a
  ReviewEscrow (pay only if the reviewer's verdict passes) and opens each one on chain after delivery.
  buy --pay ... --pay-max N --escrow-reviewer ADDR --review-with KEY@URL [--escrow-seconds S] [--verdict-out FILE] pays
  the job into that escrow (deadline S seconds, default 7200), buys the review with the escrow terms and checks the
  reviewer's signed verdict (prints escrow-verdict; --verdict-out saves it for settling on chain).
  mcp and gateway take the same --pay ... --pay-max N --escrow-reviewer ADDR [--escrow-seconds S]: buy_inference returns
  escrow_verdict (gateway: silkbroad.escrowVerdict), which saved as a file is the --verdict input of escrow-settle.
  escrow-settle --verdict FILE --pay-wallet EVMKEY --pay-rpc URL [--wait-open S] submits that verdict to the escrow
  (pass pays the seller, fail refunds the buyer; the wallet pays gas); --refund-expired refunds after the deadline.
  If the review never comes back, buy prints escrow-unreviewed and --verdict-out holds a refund ticket for that
  (mcp: escrow_refund, gateway: silkbroad.escrowRefund).
  serve accepts --tls-cert PEM --tls-key PEM for TLS. To be reachable beyond loopback, bind e.g. 0.0.0.0:PORT with TLS
  and --public-url https://HOST:PORT (the advertised origin; the cert must name HOST). /local/* stays loopback-only.
  For each HTTPS peer use --peer-cert=KEY=PEM, or --peer-cert=KEY=public to trust system CAs (a seller behind a
  TLS-terminating tunnel or reverse proxy); for an HTTPS catalog use --node-cert PEM. A seller behind such a proxy
  binds loopback without TLS and sets --public-url https://HOST:443.
  list, discover, buy, digest, buy-batch, mcp and gateway accept repeated --report FILE --trust-reporter KEY options. Use = before a leading '-'.
  Add --node-reports to also use reports the node received from neighbors; it asks only for trusted reporters' reports.
  Trusted reports rank a seller lower (severe reasons -2, others -1, once per reporter); list and buy order by that
  score. --hide-reported also hides listings at score -2 or below. --trust-list FILE --trust-curator KEY adds the
  reporters a curator's signed trust list names; a list counts only if its signer is a --trust-curator.
  --node-trust-lists also fetches those curators' lists from the node (gossiped with --share-trust-list).
  --attestation FILE (repeatable) adds reviews: a trusted signer's attestation moves its seller +1 (pass) or -1 (fail).
  URL for each peer is HTTP(S) on 127.0.0.1:PORT or https://HOST:PORT with a pinned cert. Do not put private data in a bid or prompt.
  Problem reports (#289): serve --claims-dir DIR takes buyers' claims on POST /v1/claims and stores them in DIR;
  --claims-window S --refund-policy none|discretionary|full signs that refund policy into the offer (none answers
  at once with no refund). silkbroad claim --key FILE --peer KEY@URL --job FILE [--receipt FILE] --problem
  not-delivered|wrong-output|incomplete|overcharged|other [--note TEXT] [--refund ATOMS] [--claim-out FILE] sends one
  (buy --job-out saves the job; the receipt is the last line buy prints) and prints the seller's signed answer or
  pending; claim --peer KEY@URL --claim FILE asks again. silkbroad claims --dir DIR lists them on the seller;
  claims --dir DIR --key FILE --resolve JOB_ID --outcome none|refunded [--refund ATOMS --tx 0xHASH] [--note TEXT]
  signs the answer (send a refund on chain first). report --reason unresolved-claim --claim FILE [--offer FILE]
  [--resolution FILE] publishes a claim the seller left unanswered or answered with no refund.
`;
const emit = value => console.log(canonical(value));
function opts(args, strings, multis = [], flags = []) {
  const normalized = [];
  for (let i = 0; i < args.length; i++) {
    // A valid base64url public key may itself begin with '-'; it is not an option.
    if (['--peer', '--source-from'].includes(args[i]) && /^-[A-Za-z0-9_-]{42}@https?:\/\/[a-z0-9.-]+:[0-9]+$/.test(args[i + 1])) {
      normalized.push(args[i] + '=' + args[++i]);
    } else if (['--seller', '--market-deny'].includes(args[i]) && /^-[A-Za-z0-9_-]{42}$/.test(args[i + 1])) {
      normalized.push(args[i] + '=' + args[++i]);
    } else {
      normalized.push(args[i]);
    }
  }
  return parseArgs({
    args: normalized,
    options: Object.fromEntries([
      ...strings.map(key => [key, { type: 'string', multiple: multis.includes(key) }]),
      ...flags.map(key => [key, { type: 'boolean' }]),
    ]),
  }).values;
}
// The mcp command takes every gateway option except --bind.
function withoutBind(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--bind') i++;
    else if (!args[i].startsWith('--bind=')) out.push(args[i]);
  }
  return out;
}
function required(o, name) {
  insist(typeof o[name] === 'string' && o[name].length > 0, 'missing --' + name);
  return o[name];
}
function credits(v, label) {
  insist(typeof v === 'string' && /^(0|[1-9][0-9]*)$/.test(v), 'invalid --' + label);
  return integer(Number(v), 0, MAX_CREDITS, label);
}
function certFor(url, file) {
  const isTLS = url.startsWith('https://');
  insist(isTLS === (file !== undefined), 'HTTPS requires a certificate pin; omit certificate pins for HTTP');
  return isTLS ? (file === PUBLIC_CA ? PUBLIC_CA : readFileSync(file)) : undefined;
}
function pinFiles(values = [], ids = []) {
  insist(values.length <= MAX_PEERS + 1, 'too many certificate pins');
  const pairs = values.map(spec => {
    const i = spec.indexOf('=');
    insist(i > 0 && i < spec.length - 1, 'expected peer certificate as KEY=FILE');
    const id = spec.slice(0, i);
    insist(ids.includes(id), 'certificate pin supplied for an unknown peer');
    return [id, spec.slice(i + 1)];
  });
  const files = new Map(pairs);
  insist(files.size === pairs.length, 'duplicate certificate pins');
  return files;
}
// gateway and mcp: opt-in review of every completion by a pinned reviewer, bought as its own job.
const reviewOptions = ['review-with', 'review-cert', 'review-cap'];
function reviewSettings(o) {
  const reviewers = peerList(o['review-with'], o['review-cert']);
  insist(reviewers.length > 0 || o['review-cap'] === undefined, '--review-cap requires --review-with');
  return reviewers.length ? { reviewers, reviewCap: credits(required(o, 'review-cap'), 'review-cap') } : {};
}

function peerList(values = [], certificatePins = [], source) {
  insist(values.length <= MAX_PEERS, 'too many peers');
  const peers = values.map(parsePeer);
  insist(peers.length === new Set(peers.map(p => p.id)).size, 'duplicate peer keys');
  const targets = source ? [...peers, source] : peers;
  const files = pinFiles(certificatePins, targets.map(p => p.id));
  for (const peer of targets) peer.certificate = certFor(peer.origin, files.get(peer.id));
  return peers;
}
const policyOptions = ['report', 'trust-reporter', 'trust-curator', 'trust-list', 'attestation'];
const policyFlags = ['node-reports', 'node-trust-lists', 'hide-reported'];
async function readEnvelopeFile(file) {
  const bytes = await readBytes(createReadStream(file), MAX_MESSAGE);
  // CLI envelopes are one canonical JSON line, optionally ending in LF.
  return decode(bytes.at(-1) === 10 ? bytes.subarray(0, -1) : bytes);
}
async function localPolicy(o) {
  const files = o.report ?? [];
  insist(files.length <= MAX_REPORTS, 'too many report files');
  const reports = [];
  for (const file of files) reports.push(await readEnvelopeFile(file));
  const listFiles = o['trust-list'] ?? [];
  insist(listFiles.length <= MAX_TRUST_LISTS, 'too many --trust-list files');
  const trustLists = [];
  for (const file of listFiles) trustLists.push(await readEnvelopeFile(file));
  if (o['node-trust-lists']) {
    // Only lists by the curators this client names count, so ask the node for theirs alone.
    const curators = o['trust-curator'] ?? [];
    insist(curators.length > 0, '--node-trust-lists needs --trust-curator');
    const node = required(o, 'node'), query = curators.map(id => 'curator=' + encodeURIComponent(id)).join('&');
    const relayed = await getJSON(node, LOCAL_TRUST_LISTS + '?' + query, undefined, undefined, certFor(node, o['node-cert']));
    insist(Array.isArray(relayed), 'invalid node trust lists');
    trustLists.push(...relayed.slice(0, MAX_TRUST_LISTS - trustLists.length));
  }
  if (o['node-reports']) {
    // Relayed reports carry no trust; only trusted reporters count, so ask the node for theirs alone
    // (in batches), and the shared report cap is never filled by strangers.
    const node = required(o, 'node');
    const reporters = [...trustedReporters({ trusted: o['trust-reporter'], curators: o['trust-curator'], trustLists })];
    for (let i = 0; i < reporters.length && reports.length < MAX_REPORTS; i += MAX_REPORTER_FILTER) {
      const query = reporters.slice(i, i + MAX_REPORTER_FILTER).map(id => 'reporter=' + encodeURIComponent(id)).join('&');
      const relayed = await getJSON(node, LOCAL_REPORTS + '?' + query, undefined, undefined, certFor(node, o['node-cert']));
      insist(Array.isArray(relayed), 'invalid node reports');
      reports.push(...relayed.slice(0, MAX_REPORTS - reports.length));
    }
  }
  const attestationFiles = o.attestation ?? [];
  insist(attestationFiles.length <= MAX_ATTESTATIONS, 'too many --attestation files');
  const attestations = [];
  for (const file of attestationFiles) attestations.push(await readEnvelopeFile(file));
  return createLocalPolicy({
    reports, trusted: o['trust-reporter'], curators: o['trust-curator'], trustLists, attestations,
    hide: Boolean(o['hide-reported']),
  });
}
function bidTarget(service, model) {
  if (service !== DIGEST_SERVICE) return serviceTarget(service, model);
  insist(model === undefined, 'digest bids take no model');
  return { service: DIGEST_SERVICE, ...digestService.details };
}
// --gossip-peer KEY (accept it when it dials in), KEY@ROUTE (also dial it) or entry (every known public entry point).
function expandGossipPeer(text) {
  if (text === 'entry') return ENTRY_NODES.map(({ id, route }) => ({ id, route }));
  return [gossipPeer(text)];
}
function gossipPeer(text) {
  const at = text.indexOf('@'), id = at < 0 ? text : text.slice(0, at);
  publicKey(id);
  return at < 0 ? { id } : { id, route: text.slice(at + 1) };
}

// optional: resolve to undefined instead of failing when the package (or its npm deps) is not installed.
async function peerTransport({ optional = false } = {}) {
  try {
    return await import('../integration/peer-transport/cli.mjs');
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    if (optional) return undefined;
    throw new Error('peer transport needs integration/peer-transport from the repository, with npm ci run there');
  }
}
async function testnetPayment() {
  try {
    return await import('../integration/testnet-payment/cli.mjs');
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    throw new Error('--pay needs integration/testnet-payment from the repository, with npm ci run there');
  }
}
const payOptions = ['pay', 'pay-token', 'pay-wallet'];
// A sales channel's share of the seller's payments (docs/CHANNEL-FEES.md).
const channelOptions = ['channel', 'channel-bps'];
function channelTerms(o) {
  insist((o.channel === undefined) === (o['channel-bps'] === undefined), 'provide --channel with --channel-bps');
  if (o.channel === undefined) return undefined;
  insist(/^[1-9][0-9]{0,3}$/.test(o['channel-bps']), '--channel-bps must be 1-1000');
  return { address: o.channel, bps: Number(o['channel-bps']) };
}
// --pay-mainnet confirms a --pay network that moves real USDC (base); test networks refuse it.
const mainnet = o => o['pay-mainnet'] === true;
function checkPayOptions(o, extra) {
  insist(o.pay !== undefined || !mainnet(o), '--pay-mainnet needs --pay');
  const names = [...payOptions, extra];
  insist(names.every(name => (o.pay === undefined) === (o[name] === undefined)),
    'provide --pay with ' + names.slice(1).map(n => '--' + n).join(', '));
}
// buy, gateway and mcp: optional test-token payment, prepaid in batches with --pay-batch N --pay-credit FILE (#66).
// Metered offers (--per, paid tunnels) take --pay-deposit ATOMS instead of --pay-max: one deposit covers jobs until
// its balance is below one unit; --pay-credit FILE keeps that balance between runs (#104, #106).
const buyerPayOptions = [...payOptions, 'pay-max', 'pay-batch', 'pay-credit', 'pay-deposit'];
function checkBuyerPayOptions(o) {
  insist(o['pay-deposit'] === undefined || o['pay-max'] === undefined, '--pay-max is for fixed-price offers, --pay-deposit for metered ones');
  checkPayOptions(o, o['pay-deposit'] === undefined ? 'pay-max' : 'pay-deposit');
}
async function buyerPay(o) {
  checkBuyerPayOptions(o);
  if (o['escrow-reviewer'] !== undefined) {
    // buy --escrow-reviewer ADDR (#48): the job is paid into the seller's ReviewEscrow; the review job is paid plainly.
    const escrowBuy = (await testnetPayment()).buyEscrowPayment({ network: o.pay, token: o['pay-token'], walletFile: o['pay-wallet'], mainnet: mainnet(o),
      maxAtoms: credits(o['pay-max'], 'pay-max'), reviewer: o['escrow-reviewer'], seconds: Number(o['escrow-seconds'] ?? 7200) });
    return Object.assign(escrowBuy.pay, { escrowBuy });
  }
  return o.pay === undefined ? undefined : (await testnetPayment()).buyPayment({
    network: o.pay, token: o['pay-token'], walletFile: o['pay-wallet'], mainnet: mainnet(o),
    ...(o['pay-max'] === undefined ? { deposit: credits(o['pay-deposit'], 'pay-deposit') } : { maxAtoms: credits(o['pay-max'], 'pay-max') }),
    batch: o['pay-batch'] === undefined ? undefined : credits(o['pay-batch'], 'pay-batch'), creditFile: o['pay-credit'] });
}
// mcp and gateway --escrow-reviewer ADDR [--escrow-seconds S] (#48): every buy pays into the seller's review escrow.
function checkAgentEscrow(o) {
  insist(o['escrow-reviewer'] === undefined || (o.pay !== undefined && o['pay-max'] !== undefined && o['pay-batch'] === undefined
    && o['review-with'] !== undefined && o.pass === undefined), '--escrow-reviewer needs --pay with --pay-max and --review-with, and no batch or pass');
  insist(o['escrow-reviewer'] !== undefined || o['escrow-seconds'] === undefined, '--escrow-seconds needs --escrow-reviewer');
  checkEscrowSeconds(o);
}
const checkEscrowSeconds = o => insist(o['escrow-seconds'] === undefined || /^[1-9][0-9]{2,5}$/.test(o['escrow-seconds']),
  '--escrow-seconds S (660-604800)');
// buy --spend-journal FILE --daily-cap N --seller-daily-cap N (#108): per-day caps from a local journal.
const spendOptions = ['spend-journal', 'daily-cap', 'seller-daily-cap'];
function spendLimits(o) {
  const caps = o['daily-cap'] !== undefined || o['seller-daily-cap'] !== undefined;
  insist(caps === (o['spend-journal'] !== undefined), '--daily-cap and --seller-daily-cap need --spend-journal FILE, and it needs one of them');
  if (!caps) return {};
  return { limits: new SpendLimits(o['spend-journal'], {
    dailyCap: o['daily-cap'] === undefined ? undefined : credits(o['daily-cap'], 'daily-cap'),
    sellerDailyCap: o['seller-daily-cap'] === undefined ? undefined : credits(o['seller-daily-cap'], 'seller-daily-cap'),
  }) };
}
const MAX_CONNECTOR_CONFIG = 64 * 1024;
const UPSTREAM_PACKAGE = '@silkbroad/connector-openai-upstream';
const OLLAMA_PACKAGE = '@silkbroad/connector-ollama';
const LLAMA_PACKAGE = '@silkbroad/connector-llama';
const GATEWAY_PACKAGE = '@silkbroad/openai-gateway';
// Maps the node's --upstream-* flags onto the connector package's own flags (#246).
function upstreamCommand(command, o, maxPrompt, maxOutput) {
  return [...command, '--url', o['upstream-openai'], '--model', o['upstream-model'], '--key-file', o['upstream-key-file'],
    ...(maxPrompt === undefined ? [] : ['--max-prompt-bytes', String(maxPrompt)]),
    ...(maxOutput === undefined ? [] : ['--max-output-bytes', String(maxOutput)]),
    ...(o['upstream-cost'] === undefined ? [] : ['--cost', o['upstream-cost'], '--margin', o.margin])];
}
// A connector's own settings, as a JSON object; secrets belong in files the connector reads itself.
function readConnectorConfig(file) {
  if (file === undefined) return {};
  const bytes = readFileSync(file);
  insist(bytes.length <= MAX_CONNECTOR_CONFIG, 'connector config over 64 KiB');
  const config = JSON.parse(bytes.toString('utf8'));
  insist(config && typeof config === 'object' && !Array.isArray(config), 'connector config must be a JSON object');
  return config;
}
// --resell-catalog FILE: a JSON list of resold x402 endpoints, each its own offer from this seller:
// [{ "service": "date/add-v1", "url": "https://...", "method": "GET", "max": 1000, "offer": 2 }]. max = atoms our wallet
// pays the upstream per call at most; offer = credits the buyer pays (1 credit = 1000 atoms), never below max.
export function readResaleCatalog(file) {
  const bytes = readFileSync(file);
  insist(bytes.length <= MAX_CONNECTOR_CONFIG, 'resale catalog over 64 KiB');
  let list;
  try { list = JSON.parse(bytes.toString('utf8')); } catch { insist(false, 'resale catalog is not JSON'); }
  insist(Array.isArray(list) && list.length > 0, 'resale catalog must be a non-empty JSON list');
  const seen = new Set();
  return list.map((entry, i) => {
    const at = 'resale catalog entry ' + i + ': ';
    insist(entry && typeof entry === 'object' && !Array.isArray(entry) &&
      Object.keys(entry).every(k => ['service', 'url', 'method', 'max', 'offer'].includes(k)), at + 'takes service, url, method, max, offer');
    try { serviceID(entry.service); } catch { insist(false, at + 'service must look like name/thing-v1'); }
    insist(!seen.has(entry.service), at + 'service ' + entry.service + ' listed twice');
    seen.add(entry.service);
    insist(typeof entry.url === 'string', at + 'url must be a string');
    insist(entry.method === undefined || entry.method === 'POST' || entry.method === 'GET', at + 'method must be POST or GET');
    insist(Number.isSafeInteger(entry.max) && entry.max > 0, at + 'max must be a positive whole number of atoms');
    insist(Number.isSafeInteger(entry.offer) && entry.offer > 0 && entry.offer * 1000 >= entry.max, at + 'offer (credits) must cover max (1 credit = 1000 atoms)');
    return { service: entry.service, url: entry.url, method: entry.method ?? 'POST', max: entry.max, offer: entry.offer };
  });
}
// --connector-offers: a JSON list [{ "url": "http://...", "offer": CREDITS }], from a file or fetched from an
// http(s) URL (such as the x402 resale connector's /offers.json). Each url is an HTTP connector; each becomes its own
// per-job offer at its own price.
export async function readConnectorOffers(source) {
  let text;
  if (/^https?:\/\//.test(source)) {
    const response = await fetch(source, { signal: AbortSignal.timeout(30_000) });
    insist(response.ok, '--connector-offers ' + source + ' answered HTTP ' + response.status);
    text = await response.text();
  } else text = readFileSync(source, 'utf8');
  insist(Buffer.byteLength(text) <= MAX_CONNECTOR_CONFIG, 'connector offers over 64 KiB');
  let list;
  try { list = JSON.parse(text); } catch { insist(false, 'connector offers are not JSON'); }
  insist(Array.isArray(list) && list.length > 0 && list.length <= MAX_EXTRA_OFFERS, 'connector offers must be a JSON list of 1-' + MAX_EXTRA_OFFERS + ' entries');
  return list.map((entry, i) => {
    const at = 'connector offer ' + i + ': ';
    insist(entry && typeof entry === 'object' && !Array.isArray(entry) && Object.keys(entry).every(k => ['url', 'offer'].includes(k)), at + 'takes url and offer');
    insist(typeof entry.url === 'string' && /^https?:\/\/[^\s]+$/.test(entry.url), at + 'url must be an http(s) URL');
    insist(Number.isSafeInteger(entry.offer) && entry.offer > 0 && entry.offer <= MAX_CREDITS, at + 'offer must be a positive whole number of credits');
    return { url: entry.url, offer: entry.offer };
  });
}
// The signed job is what a reviewer needs to check the request (see `attest --request`); same on HTTP and libp2p (#162).
// buy --review-with: a paid review of the finished job, bought over HTTP from the reviewers after the main job,
// whichever path that job took (#164).
async function buyReviewOf(o, result, { reviewers, pay, ...args }) {
  if (!reviewers.length) return;
  // #195: the review goes over the reviewer's signed libp2p route too, when it has one; HTTP otherwise.
  const p2p = o['no-peer-transport'] ? undefined : await peerTransport({ optional: true });
  // #48: with --escrow-reviewer the review input carries the job's escrow terms and the reviewer signs a verdict for it.
  const escrowBuy = pay?.escrowBuy, escrow = escrowBuy?.escrow();
  insist(escrowBuy === undefined || escrow !== undefined, 'the seller took no escrow payment for this job');
  let review;
  try {
    review = await buyReview({ ...args, pay: escrowBuy ? escrowBuy.review : pay, p2p, reviewers, escrow,
      job: result.job, output: result.output, receipt: result.receipt });
  } catch (error) {
    // #212: the job is already in the escrow; leave a refund ticket for `escrow-settle --refund-expired` after the deadline.
    if (escrowBuy !== undefined) saveRefundTicket(o, escrowBuy.refundTicket({ escrow, jobId: envelopeID(result.job) }));
    throw error;
  }
  if (review.route !== undefined) emit({ status: 'review-route', route: review.route });
  if (o['attestation-out'] !== undefined) writeFileSync(o['attestation-out'], canonical(review.attestation) + '\n', { flag: 'wx' });
  emit(review.reviewReceipt);
  emit(review.attestation);
  if (escrowBuy === undefined) return;
  let verdict;
  try {
    verdict = await escrowBuy.checkVerdict({ escrow, jobId: envelopeID(result.job), ...review.escrowVerdict });
  } catch (error) {
    saveRefundTicket(o, escrowBuy.refundTicket({ escrow, jobId: envelopeID(result.job) }));
    throw error;
  }
  if (o['verdict-out'] !== undefined) writeFileSync(o['verdict-out'], canonical(verdict) + '\n', { flag: 'wx', mode: 0o600 });
  emit({ status: 'escrow-verdict', escrowId: verdict.escrowId, pass: verdict.pass, contract: verdict.contract, deadline: verdict.deadline });
}
function saveRefundTicket(o, ticket) {
  if (o['verdict-out'] !== undefined) writeFileSync(o['verdict-out'], canonical(ticket) + '\n', { flag: 'wx', mode: 0o600 });
  emit({ status: 'escrow-unreviewed', escrowId: ticket.escrowId, contract: ticket.contract, deadline: ticket.deadline });
}
// A signed envelope saved as one line (buy --job-out, the receipt line buy prints, claim --claim-out, a resolution).
function readEnvelopeLine(file, label) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error(label + ' must be a file holding one saved signed envelope'); }
}
// serve --claims-dir DIR [--claims-window S --refund-policy none|discretionary|full] (#289).
function claimSettings(o) {
  insist(o['claims-dir'] !== undefined || (o['claims-window'] === undefined && o['refund-policy'] === undefined), '--claims-window and --refund-policy need --claims-dir');
  if (o['claims-dir'] === undefined) return {};
  insist(o.offer !== undefined, '--claims-dir needs --offer');
  insist((o['claims-window'] === undefined) === (o['refund-policy'] === undefined), '--claims-window and --refund-policy go together');
  return { claims: { dir: o['claims-dir'], ...(o['refund-policy'] === undefined ? {} : { policy: { window: Number(o['claims-window']), refund: o['refund-policy'] } }) } };
}
function saveJob(o, result) {
  if (o['job-out'] !== undefined) writeFileSync(o['job-out'], canonical(result.job) + '\n', { flag: 'wx' });
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || command === 'help') { process.stdout.write(usage); return; }
  if (command === 'keygen') {
    const o = opts(args, ['out']);
    console.log(createKey(required(o, 'out')));
  } else if (command === 'wallet') {
    const o = opts(args, ['out']);
    console.log((await testnetPayment()).newWallet(required(o, 'out')));
  } else if (command === 'id') {
    const o = opts(args, ['key']);
    console.log(publicID(loadKey(required(o, 'key'))));
  } else if (command === 'serve') {
    const o = opts(args,
      ['key', 'bind', 'peer', 'offer', 'bid', 'bid-max', 'bid-service', 'bid-model', 'ollama-model', 'ollama-port', 'llama-model', 'llama-port', 'source-from', 'source-cap', 'tls-cert', 'tls-key', 'peer-cert', 'upstream-openai', 'upstream-model', 'upstream-key-file', 'upstream-cost', 'margin', 'peer-transport-buyer', 'gossip-peer', 'peer-transport-ws', 'public-url', 'share-report', 'share-trust-list', 'max-concurrent', 'capacity', 'max-seconds', 'per', 'step', 'period', 'pass-jobs', 'max-prompt-bytes', 'max-output-bytes', 'key-rate', 'ip-rate', 'connector', 'connector-config', 'connector-cmd', 'connector-url', 'resell-x402', 'resell-service', 'resell-wallet', 'resell-max', 'resell-method', 'resell-catalog', 'connector-offers', ...payOptions, 'pay-journal', 'pay-rpc', 'pay-rpc2', 'pay-batch', 'pay-deposit-max', ...channelOptions, 'escrow', 'escrow-reviewer', 'escrow-max-seconds', 'tunnel-allow', 'tunnel-price', 'tunnel-per', 'relay', 'accept', 'trust-reporter', 'trust-curator', 'announce-route', 'verdict-key', 'verdict-rpc', 'claims-dir', 'claims-window', 'refund-policy', 'description', 'example', 'announce', 'market-deny'],
      ['announce', 'market-deny', 'peer', 'peer-cert', 'peer-transport-buyer', 'gossip-peer', 'share-report', 'share-trust-list', 'tunnel-allow', 'trust-reporter', 'trust-curator', 'announce-route', 'escrow-reviewer'], ['pay-mainnet', 'referrals', 'digest-service', 'review-service', 'peer-transport', 'no-peer-transport', 'open-admission', 'gossip-open', 'pay-settle-first', 'market-directory']);
    // The peer transport is on by default when integration/peer-transport is installed (#107). Any libp2p flag requires it;
    // with none, the node joins as an open gossip peer on loopback. --no-peer-transport keeps the node HTTP-only.
    const peerFlags = o['peer-transport-buyer'] !== undefined || o['gossip-peer'] !== undefined || Boolean(o['gossip-open']) ||
      o['peer-transport-ws'] !== undefined || o['tunnel-price'] !== undefined || o['announce-route'] !== undefined ||
      ['relay', 'accept', 'trust-reporter', 'trust-curator'].some(name => o[name] !== undefined);
    insist(o.relay === undefined || ['all', 'trusted', 'own'].includes(o.relay), '--relay must be all, trusted or own');
    insist(o.accept === undefined || ['all', 'trusted'].includes(o.accept), '--accept must be all or trusted');
    for (const id of [...(o['trust-reporter'] ?? []), ...(o['trust-curator'] ?? [])]) publicKey(id);
    const requirePeerTransport = Boolean(o['peer-transport']) || peerFlags;
    insist(!o['no-peer-transport'] || !requirePeerTransport,
      '--no-peer-transport cannot go with --peer-transport, --peer-transport-buyer, --gossip-peer, --gossip-open, --peer-transport-ws, tunnels or gossip policy flags');
    const gossiping = o['gossip-peer'] !== undefined || Boolean(o['gossip-open']);
    insist(!requirePeerTransport || o['tls-cert'] === undefined, '--peer-transport forwards to a plain loopback node; omit --tls-cert');
    const autoPeerTransport = !requirePeerTransport && !o['no-peer-transport'] && o['tls-cert'] === undefined;
    insist(o['peer-transport-ws'] === undefined || (/^(0|[1-9][0-9]{0,4})$/.test(o['peer-transport-ws']) && Number(o['peer-transport-ws']) <= 65535),
      '--peer-transport-ws needs a port 0-65535');
    // #244: --tunnel-price sells tunnels through a tunnel connector; --tunnel-allow is the shorthand for the built-in proxy one.
    const connectorFlag = o.connector !== undefined || o['connector-cmd'] !== undefined || o['connector-url'] !== undefined;
    insist((o['tunnel-allow'] === undefined || o['tunnel-price'] !== undefined) && (o['tunnel-per'] === undefined || o['tunnel-price'] !== undefined) &&
      (o['tunnel-price'] === undefined || o['tunnel-allow'] !== undefined || connectorFlag),
      'provide --tunnel-allow HOST:PORT... or a tunnel connector with --tunnel-price N [--tunnel-per unit:byte|unit:kib|unit:mib]');
    insist(o['tunnel-allow'] === undefined || !connectorFlag, 'choose --tunnel-allow or a tunnel connector, not both');
    // #193: an --offer with --open-admission signs routes into the tunnel offer too and takes tunnels from any buyer.
    insist(o['tunnel-price'] === undefined || o['peer-transport-buyer'] !== undefined || (o['open-admission'] && o.offer !== undefined),
      'tunnels need --peer-transport with --peer-transport-buyer, or --offer with --open-admission');
    insist(o['tunnel-per'] === undefined || ['unit:byte', 'unit:kib', 'unit:mib'].includes(o['tunnel-per']), 'invalid --tunnel-per (unit:byte, unit:kib or unit:mib)');
    insist(o['max-concurrent'] === undefined || /^[1-9][0-9]{0,3}$/.test(o['max-concurrent']), 'invalid --max-concurrent');
    insist(o.capacity === undefined || o.capacity === 'unlimited' || (/^(0|[1-9][0-9]{0,15})$/.test(o.capacity) && Number(o.capacity) <= 1e15), 'invalid --capacity (units 0-10^15, or unlimited)');
    insist(o.capacity === undefined || o.offer !== undefined, '--capacity needs --offer');
    insist(o['max-seconds'] === undefined || (/^[1-9][0-9]{0,2}$/.test(o['max-seconds']) && Number(o['max-seconds']) <= MAX_JOB_SECONDS), 'invalid --max-seconds (1-' + MAX_JOB_SECONDS + ')');
    insist((o.per === 'period') === (o.period !== undefined) && (o.period === undefined || (/^[1-9][0-9]{0,7}$/.test(o.period) && Number(o.period) <= MAX_PERIOD)),
      '--per period and --period SECONDS (1-' + MAX_PERIOD + ') go together');
    insist(o['pass-jobs'] === undefined || (o.period !== undefined && /^[1-9][0-9]{0,6}$/.test(o['pass-jobs']) && Number(o['pass-jobs']) <= MAX_PASS_JOBS),
      '--pass-jobs N (1-' + MAX_PASS_JOBS + ') needs --per period --period S');
    insist(o.step === undefined || (o.per === 'second' && /^[1-9][0-9]{0,2}$/.test(o.step) && Number(o.step) <= 600), 'invalid --step (1-600, needs --per second)');
    for (const name of ['key-rate', 'ip-rate']) {
      insist(o[name] === undefined || /^[1-9][0-9]{0,4}$/.test(o[name]), 'invalid --' + name);
      insist(o[name] === undefined || o['open-admission'], '--' + name + ' requires --open-admission');
    }
    insist(!o['open-admission'] || o.offer !== undefined || o['upstream-cost'] !== undefined, '--open-admission requires --offer');
    // Market directory (docs/SELL.md): --announce tells directories about this seller; --market-directory runs one.
    const announceTo = (o.announce ?? []).flatMap(directories);
    insist(announceTo.length === 0 || (o.offer !== undefined && o['open-admission']), '--announce needs --offer and --open-admission: buyers there are strangers');
    insist(announceTo.length === 0 || o['public-url'] !== undefined || announceTo.every(url => url.startsWith('http://127.0.0.1:')),
      '--announce needs --public-url https://HOST:PORT, the address buyers reach this node at');
    const exampleInput = o.example === undefined ? undefined : jsonObject(o.example, 'example');
    insist(o['market-deny'] === undefined || o['market-directory'] || o['gossip-open'], '--market-deny needs --market-directory or --gossip-open');
    checkPayOptions(o, 'pay-journal');
    insist(o.pay !== undefined || (o['pay-rpc'] === undefined && o['pay-rpc2'] === undefined), '--pay-rpc needs --pay');
    const channel = channelTerms(o);
    insist(o.pay !== undefined || channel === undefined, '--channel needs --pay');
    insist(o.pay !== undefined || o['pay-batch'] === undefined, '--pay-batch needs --pay');
    insist(o.pay !== undefined || o['pay-deposit-max'] === undefined, '--pay-deposit-max needs --pay');
    // Review escrow (#48): --escrow CONTRACT with one or more --escrow-reviewer ADDR; a fixed-price paid offer only.
    insist(o.escrow === undefined || (o.pay !== undefined && o.per === undefined), '--escrow needs --pay and a fixed-price offer');
    insist((o.escrow === undefined) === (o['escrow-reviewer'] === undefined), 'provide --escrow with --escrow-reviewer');
    insist(o['escrow-max-seconds'] === undefined || (o.escrow !== undefined && /^[1-9][0-9]{2,5}$/.test(o['escrow-max-seconds'])),
      '--escrow-max-seconds S (600-604800) needs --escrow');
    const upstreamOptions = ['upstream-model', 'upstream-key-file'];
    insist(upstreamOptions.every(name => (o['upstream-openai'] === undefined) === (o[name] === undefined)),
      'provide --upstream-openai with --upstream-model and --upstream-key-file');
    insist((o.bid === undefined) === (o['bid-max'] === undefined), 'provide --bid and --bid-max together');
    insist(o.bid !== undefined || (o['bid-service'] === undefined && o['bid-model'] === undefined),
      'bid service/model requires --bid');
    insist(o['ollama-port'] === undefined || o['ollama-model'] !== undefined, 'Ollama port requires --ollama-model');
    insist((o['source-from'] === undefined) === (o['source-cap'] === undefined),
      'provide --source-from and --source-cap together');
    insist((o['llama-port'] === undefined) === (o['llama-model'] === undefined), 'provide both --llama-port and --llama-model');
    const modes = ['llama-model', 'ollama-model', 'source-from', 'digest-service', 'review-service', 'upstream-openai', 'connector', 'connector-cmd', 'connector-url', 'resell-x402'].filter(name => o[name] !== undefined);
    insist(modes.length <= 1, 'choose only one seller adapter');
    // --resell-x402: sell an existing x402 endpoint on SilkBroad; our wallet pays it per call, up to --resell-max atoms.
    const resale = ['resell-service', 'resell-max'];
    insist([...resale, 'resell-wallet'].every(name => o['resell-x402'] === undefined || o[name] !== undefined) &&
      resale.every(name => o[name] === undefined || o['resell-x402'] !== undefined),
      '--resell-x402 needs --resell-service, --resell-wallet and --resell-max (and they need it)');
    // --resell-catalog FILE: more offers from this seller, one per resold x402 endpoint (see readResaleCatalog).
    const catalog = o['resell-catalog'] === undefined ? [] : readResaleCatalog(o['resell-catalog']);
    insist(o['resell-catalog'] === undefined || (o['resell-wallet'] !== undefined && o.offer !== undefined && o.per === undefined),
      '--resell-catalog needs --resell-wallet and a per-job main --offer');
    insist(o['resell-wallet'] === undefined || o['resell-x402'] !== undefined || o['resell-catalog'] !== undefined,
      '--resell-wallet needs --resell-x402 or --resell-catalog');
    // Our wallet pays each upstream call: strangers (open admission) must pay us first.
    insist(o['resell-catalog'] === undefined || !o['open-admission'] || o.pay !== undefined, '--resell-catalog with --open-admission needs --pay');
    insist(o['resell-method'] === undefined || o['resell-x402'] !== undefined, '--resell-method needs --resell-x402');
    // --connector-offers FILE|URL: more per-job offers, each an HTTP connector at its own price, e.g. the
    // x402 resale connector's price ladder (its /offers.json). --pay-settle-first: settle each buyer payment before
    // the job runs, for connectors that spend money per call.
    const connectorOffers = o['connector-offers'] === undefined ? [] : await readConnectorOffers(o['connector-offers']);
    insist(o['connector-offers'] === undefined || (o.offer !== undefined && o.per === undefined), '--connector-offers needs a per-job main --offer');
    insist(o['connector-offers'] === undefined || !o['open-admission'] || o.pay !== undefined, '--connector-offers with --open-admission needs --pay');
    insist(catalog.length + connectorOffers.length <= MAX_EXTRA_OFFERS, 'at most ' + MAX_EXTRA_OFFERS + ' extra offers (--resell-catalog and --connector-offers together)');
    insist(!o['pay-settle-first'] || o.pay !== undefined, '--pay-settle-first needs --pay');
    if (o['resell-x402'] !== undefined) {
      insist(o['resell-method'] === undefined || ['POST', 'GET'].includes(o['resell-method']), '--resell-method must be POST or GET');
      insist(/^[1-9][0-9]{0,9}$/.test(o['resell-max']), '--resell-max must be a positive whole number of atoms');
      insist(o.offer !== undefined && o.per === undefined, '--resell-x402 sells per job: give --offer CREDITS and no --per');
      // Each call pays its upstream cost first: the offer may not be priced below the per-call cap.
      insist(credits(o.offer, 'offer') * 1000 >= Number(o['resell-max']), '--offer must cover --resell-max (1 credit = 1000 atoms)');
    }
    insist(o['connector-config'] === undefined || o.connector !== undefined, '--connector-config needs --connector');
    insist((o['upstream-cost'] === undefined) === (o.margin === undefined), 'provide --upstream-cost and --margin together');
    insist(o['upstream-cost'] === undefined || o['upstream-openai'] !== undefined, '--upstream-cost requires --upstream-openai');
    insist(o['upstream-cost'] === undefined || o.offer === undefined, 'choose --offer or --upstream-cost with --margin, not both');
    const rates = o['upstream-cost'] === undefined ? undefined : parseRates(o['upstream-cost']);
    insist(o['max-prompt-bytes'] === undefined || (/^[1-9][0-9]{0,6}$/.test(o['max-prompt-bytes']) &&
      Number(o['max-prompt-bytes']) <= MAX_PROMPT_CEILING), 'invalid --max-prompt-bytes (1-' + MAX_PROMPT_CEILING + ')');
    const maxPrompt = o['max-prompt-bytes'] === undefined ? undefined : Number(o['max-prompt-bytes']);
    insist(maxPrompt === undefined || !(o['digest-service'] || o['review-service'] || o['llama-model'] !== undefined ||
      o['ollama-model'] !== undefined || o['source-from'] !== undefined || o.connector !== undefined || o['connector-cmd'] !== undefined || o['connector-url'] !== undefined), '--max-prompt-bytes works with the mock model or --upstream-openai only');
    insist(o['max-output-bytes'] === undefined || (/^[1-9][0-9]{0,5}$/.test(o['max-output-bytes']) &&
      Number(o['max-output-bytes']) <= MAX_OUTPUT_CEILING), 'invalid --max-output-bytes (1-' + MAX_OUTPUT_CEILING + ')');
    const maxOutput = o['max-output-bytes'] === undefined ? undefined : Number(o['max-output-bytes']);
    insist(maxOutput === undefined || !(o['digest-service'] || o['review-service'] || o['llama-model'] !== undefined ||
      o['ollama-model'] !== undefined || o['source-from'] !== undefined || o.connector !== undefined || o['connector-cmd'] !== undefined || o['connector-url'] !== undefined), '--max-output-bytes works with the mock model or --upstream-openai only');
    if (rates) o.offer = String(offerPrice(rates, parseMargin(o.margin), maxPrompt, maxOutput));
    // A connector with --tunnel-price may be a tunnel connector (checked once it describes itself), which needs no --offer.
    insist(modes.length === 0 || o.offer !== undefined || (connectorFlag && o['tunnel-price'] !== undefined), 'seller mode requires --offer');
    insist(o.pay === undefined || o.offer !== undefined || o['tunnel-price'] !== undefined, '--pay requires --offer or --tunnel-price');
    insist((o['tls-cert'] === undefined) === (o['tls-key'] === undefined),
      'provide --tls-cert and --tls-key together');
    const tls = o['tls-cert'] === undefined ? undefined :
      { cert: readFileSync(o['tls-cert']), key: readFileSync(o['tls-key']) };
    const shared = o['share-report'] ?? [];
    insist(shared.length === 0 || o.referrals || gossiping, '--share-report requires --referrals, --gossip-peer or --gossip-open');
    insist(shared.length <= MAX_REPORTS_PER_RELAY, 'too many --share-report files');
    const shareReports = [];
    for (const file of shared) shareReports.push(await readEnvelopeFile(file));
    const sharedLists = o['share-trust-list'] ?? [];
    insist(sharedLists.length === 0 || gossiping, '--share-trust-list requires --gossip-peer or --gossip-open');
    insist(sharedLists.length <= MAX_TRUST_LISTS, 'too many --share-trust-list files');
    const shareTrustLists = [];
    for (const file of sharedLists) shareTrustLists.push(await readEnvelopeFile(file));
    const key = loadKey(required(o, 'key'));
    const source = o['source-from'] === undefined ? undefined : parsePeer(o['source-from']);
    const peers = peerList(o.peer, o['peer-cert'], source);
    let adapter = o['digest-service'] ? digestService : maxPrompt === undefined && maxOutput === undefined ? undefined : mockUpTo(maxPrompt, maxOutput);
    // #48: --verdict-key FILE (a test-only EVM key) also signs escrow verdicts for review inputs that carry escrow terms.
    insist(o['verdict-key'] === undefined || o['review-service'], '--verdict-key needs --review-service');
    // #207: --verdict-rpc URL also submits each signed verdict to the escrow on chain (the verdict key pays gas).
    insist(o['verdict-rpc'] === undefined || o['verdict-key'] !== undefined, '--verdict-rpc needs --verdict-key');
    if (o['review-service']) adapter = reviewService(key, o['verdict-key'] === undefined ? {} :
      { verdicts: (await testnetPayment()).verdictSigner({ walletFile: o['verdict-key'], settleRpc: o['verdict-rpc'],
        log: (status, fields) => emit({ ...fields, status }) }) });
    // #246: --llama-model runs through @silkbroad/connector-llama.
    const llamaPackage = o['llama-model'] === undefined ? undefined : findConnectorPackage(LLAMA_PACKAGE);
    insist(llamaPackage === undefined || llamaPackage.command, LLAMA_PACKAGE + ' must have a bin');
    if (o['llama-model'] !== undefined) {
      insist(/^[1-9][0-9]{0,4}$/.test(o['llama-port']), 'llama.cpp port must be numeric');
      // The built-in llama.cpp adapter is gone (#246): the package is required.
      insist(llamaPackage, '--llama-model needs ' + LLAMA_PACKAGE + ': npm install ' + LLAMA_PACKAGE + ' (SilkBroad/connectors)');
    }
    // #197: source jobs go over the libp2p route the source signed into its offer when the package is installed.
    if (source) adapter = peerSource({ key, source, sourceCap: credits(o['source-cap'], 'source-cap'),
      p2p: o['no-peer-transport'] ? undefined : await peerTransport({ optional: true }),
      onRoute: route => emit({ status: 'source-route', route }) });
    // #246: --upstream-openai runs through @silkbroad/connector-openai-upstream (SilkBroad/connectors); the node has
    // no built-in OpenAI adapter. --upstream-cost/--margin still price the offer here (src/upstream-pricing.mjs).
    const upstreamPackage = o['upstream-openai'] === undefined ? undefined : findConnectorPackage(UPSTREAM_PACKAGE);
    insist(upstreamPackage === undefined || upstreamPackage.command, UPSTREAM_PACKAGE + ' must have a bin');
    insist(o['upstream-openai'] === undefined || upstreamPackage,
      '--upstream-openai needs ' + UPSTREAM_PACKAGE + ': npm install ' + UPSTREAM_PACKAGE + ' (SilkBroad/connectors)');
    // #246: --ollama-model runs through @silkbroad/connector-ollama.
    const ollamaPackage = o['ollama-model'] === undefined ? undefined : findConnectorPackage(OLLAMA_PACKAGE);
    insist(ollamaPackage === undefined || ollamaPackage.command, OLLAMA_PACKAGE + ' must have a bin');
    if (o['ollama-model'] !== undefined) {
      insist(o.offer !== undefined, 'Ollama model requires --offer');
      insist(/^[1-9][0-9]{0,4}$/.test(o['ollama-port'] ?? '11434'), 'Ollama port must be numeric');
      // The built-in Ollama adapter is gone (#246): the package is required.
      insist(ollamaPackage, '--ollama-model needs ' + OLLAMA_PACKAGE + ': npm install ' + OLLAMA_PACKAGE + ' (SilkBroad/connectors)');
    }
    // Every seller adapter runs behind the connector contract (#101); --connector loads a third-party one.
    // --connector-cmd runs a connector in any language over JSON lines (#243, spec/connectors.md).
    // --connector also takes an installed package name (#245): a `bin` runs over JSON lines, else its module loads.
    const pkg = o.connector !== undefined && isConnectorPackage(o.connector) ? resolveConnectorPackage(o.connector) : undefined;
    insist(!pkg?.command || o['connector-config'] === undefined, '--connector-config works with connector modules, not JSON-lines packages');
    let connector = o.connector !== undefined && !pkg?.command ? await loadConnector(pkg?.module ?? o.connector, readConnectorConfig(o['connector-config']))
      : adapter === undefined ? undefined : fromAdapter(adapter);
    if (o['resell-x402'] !== undefined) {
      const { resaleConnector } = await import('../integration/testnet-payment/x402-upstream.mjs').catch(error => {
        throw error.code === 'ERR_MODULE_NOT_FOUND' ? new Error('--resell-x402 needs integration/testnet-payment from the repository, with npm ci run there') : error; });
      connector = resaleConnector({ url: o['resell-x402'], method: o['resell-method'] ?? 'POST', service: o['resell-service'], maxAtoms: Number(o['resell-max']),
        walletFile: o['resell-wallet'], log: (status, data) => emit({ status, ...data }) });
    }
    let extraOffers = [];
    if (catalog.length > 0) {
      const { resaleConnector } = await import('../integration/testnet-payment/x402-upstream.mjs');
      extraOffers = catalog.map(entry => ({ price: entry.offer, adapter: toAdapter(resaleConnector({ url: entry.url, method: entry.method,
        service: entry.service, maxAtoms: entry.max, walletFile: o['resell-wallet'], log: (status, data) => emit({ status, ...data }) }),
      event => emit({ status: 'connector-event', ...event })) }));
    }
    for (const { url, offer } of connectorOffers) {
      const remote = await connectConnector(url);
      process.once('exit', () => remote.close());
      extraOffers.push({ price: offer, adapter: toAdapter(remote.connector, event => emit({ status: 'connector-event', ...event })) });
    }
    // --connector-url calls one over HTTP, locally or remotely (same protocol, one request per job).
    if (o['connector-cmd'] !== undefined || o['connector-url'] !== undefined || pkg?.command || upstreamPackage || ollamaPackage || llamaPackage) {
      const spawned = upstreamPackage ? await spawnConnector(upstreamCommand(upstreamPackage.command, o, maxPrompt, maxOutput))
        : ollamaPackage ? await spawnConnector([...ollamaPackage.command, '--model', o['ollama-model'], '--port', o['ollama-port'] ?? '11434'])
        : llamaPackage ? await spawnConnector([...llamaPackage.command, '--model', o['llama-model'], '--port', o['llama-port']])
        : pkg?.command ? await spawnConnector(pkg.command)
        : o['connector-cmd'] !== undefined ? await spawnConnector(o['connector-cmd']) : await connectConnector(o['connector-url']);
      process.once('exit', () => spawned.close());
      insist(o.per === undefined || !o.per.startsWith('unit:') || o.per === 'unit:byte' || spawned.meters.includes(o.per),
        'the connector does not count ' + o.per + ' (it counts: ' + (spawned.meters.join(', ') || 'nothing') + ')');
      connector = spawned.connector;
    }
    // A tunnel connector (delivery "tunnel", #244) sells net/tunnel-v1 bytes under --tunnel-price, not jobs under --offer.
    let tunnelConnector;
    if (connector?.delivery === 'tunnel') { tunnelConnector = connector; connector = undefined; }
    insist((tunnelConnector !== undefined) === (o['tunnel-price'] !== undefined && o['tunnel-allow'] === undefined),
      tunnelConnector ? 'a tunnel connector needs --tunnel-price N' : '--tunnel-price needs --tunnel-allow or a connector with delivery "tunnel"');
    insist(connector === undefined || o.offer !== undefined, 'seller mode requires --offer');
    if (connector) adapter = toAdapter(connector, event => emit({ status: 'connector-event', ...event }));
    const paid = o.pay === undefined ? undefined : (await testnetPayment()).servePayment({
      network: o.pay, token: o['pay-token'], walletFile: o['pay-wallet'], journalFile: o['pay-journal'], mainnet: mainnet(o),
      rpc: o['pay-rpc'], rpc2: o['pay-rpc2'], log: (status, data) => emit({ status, ...data }),
      channel, prepayJobs: o['pay-batch'] === undefined ? undefined : credits(o['pay-batch'], 'pay-batch'),
      // A metered offer (--per) and paid tunnels take deposits of up to --pay-deposit-max atoms (#104, #106).
      metered: o.per !== undefined, settleFirst: o['resell-x402'] !== undefined || catalog.length > 0 || o['pay-settle-first'] === true, ...(o['pay-deposit-max'] === undefined ? {} : { maxDeposit: credits(o['pay-deposit-max'], 'pay-deposit-max') }),
      ...(o.escrow === undefined ? {} : { escrow: { contract: o.escrow, reviewers: o['escrow-reviewer'], maxSeconds: Number(o['escrow-max-seconds'] ?? 86400) } }) });
    const node = await startNode({
      key, payment: o.offer === undefined ? undefined : paid?.hook, listen: o.bind ?? '127.0.0.1:0', peers, tls, referrals: Boolean(o.referrals), shareReports, reportGossip: gossiping, shareTrustLists, publicUrl: o['public-url'], gossipHub: Boolean(o['gossip-open']),
      price: o.offer === undefined ? undefined : credits(o.offer, 'offer'),
      demand: o.bid, bidMax: o['bid-max'] === undefined ? undefined : credits(o['bid-max'], 'bid-max'),
      adapter, bidTarget: bidTarget(o['bid-service'], o['bid-model']),
      ...(o['max-concurrent'] === undefined ? {} : { maxConcurrent: Number(o['max-concurrent']) }),
      ...claimSettings(o),
      ...(o.capacity === undefined ? {} : { capacity: o.capacity === 'unlimited' ? {} : { available: Number(o.capacity) } }),
      ...(extraOffers.length === 0 ? {} : { extraOffers }),
      ...(o['max-seconds'] === undefined ? {} : { maxSeconds: Number(o['max-seconds']) }),
      ...(o.per === undefined ? {} : { per: o.per }),
      ...(o.step === undefined ? {} : { step: Number(o.step) }),
      ...(o.period === undefined ? {} : { period: Number(o.period) }),
      ...(o['pass-jobs'] === undefined ? {} : { passJobs: Number(o['pass-jobs']) }),
      ...(o['open-admission'] ? { openAdmission: true } : {}),
      ...(o['key-rate'] === undefined ? {} : { keyRate: Number(o['key-rate']) }),
      ...(o['ip-rate'] === undefined ? {} : { ipRate: Number(o['ip-rate']) }),
      ...(o.description === undefined ? {} : { description: o.description }),
      ...(exampleInput === undefined ? {} : { exampleInput }),
      // An open gossip hub already relays strangers' listings, so it is a market directory too.
      ...(o['market-directory'] || o['gossip-open'] ? { market: { deny: o['market-deny'] ?? [] } } : {}),
    });
    emit({ origin: node.origin, id: node.id, status: 'listening', ...(paid ? { payTo: paid.payTo } : {}) });
    paid?.settle?.start(Number(process.env.SILKBROAD_PAY_POLL_MS ?? 15_000));
    let peers2p;
    const p2p = requirePeerTransport || autoPeerTransport
      ? await peerTransport({ optional: autoPeerTransport }).catch(async error => { await node.stop(); throw error; }) : undefined;
    if (p2p) {
      try {
        const buyerKeys = (o['peer-transport-buyer'] ?? []).map(id => { publicKey(id); return id; });
        const gossipPeers = [...new Map((o['gossip-peer'] ?? []).flatMap(expandGossipPeer).map(p => [p.id, p])).values()].filter(p => p.id !== node.id);
        const services = [...new Set([...(o.offer === undefined ? [] : [(adapter ?? mock).id]), ...catalog.map(entry => entry.service), bidTarget(o['bid-service'], o['bid-model']).service])];
        const openGossip = Boolean(o['gossip-open']) || (buyerKeys.length === 0 && gossipPeers.length === 0);
        // Pinned HTTP --peer keys count as trusted too, like pinned libp2p peers.
        const policy = { relay: o.relay ?? 'all', accept: o.accept ?? 'all', curators: o['trust-curator'] ?? [],
          trusted: [...new Set([...(o['trust-reporter'] ?? []), ...peers.map(p => p.id)])] };
        // An offer with open admission signs its libp2p routes and takes libp2p jobs from any buyer (#107).
        const openJobs = Boolean(o['open-admission']) && o.offer !== undefined;
        insist(o['announce-route'] === undefined || openJobs, '--announce-route needs --offer with --open-admission');
        peers2p = await p2p.serveOverPeerTransport({ key, http: node, buyerKeys, gossipPeers, openGossip, services, policy,
          openJobs, announceRoutes: o['announce-route'] ?? [],
          ...(o['peer-transport-ws'] === undefined ? {} : { wsPort: Number(o['peer-transport-ws']) }),
          ...(o['tunnel-price'] === undefined ? {} : { tunnel: { ...(tunnelConnector ? { connector: tunnelConnector } : { allow: o['tunnel-allow'] }),
            price: credits(o['tunnel-price'], 'tunnel-price'),
            per: o['tunnel-per'] ?? 'unit:kib', ...(o['max-seconds'] === undefined ? {} : { maxSeconds: Number(o['max-seconds']) }),
            ...(paid ? { payment: paid.tunnelHook } : {}) } }),
          observe: ({ event, ...data }) => { if (!['gossip-listing', 'gossip-report', 'gossip-trust-list'].includes(event)) emit({ status: event, ...data }); } });
      } catch (error) { await node.stop(); throw error; }
      emit({ route: peers2p.route, ...(peers2p.wsRoute ? { wsRoute: peers2p.wsRoute } : {}), status: 'peer-transport' });
    }
    const announcing = announceTo.length === 0 ? undefined
      : startAnnouncing({ origin: node.origin, directories: announceTo, log: emit });
    const stop = () => { announcing?.stop(); void Promise.all([node.stop(), peers2p?.stop(), paid?.settle?.stop()]).then(() => paid?.journal.close()).catch(error => { console.error(error.message); process.exitCode = 1; }); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } else if (command === 'x402') {
    // --x402-input-schema / --x402-output-schema JSON: body schemas for GET /openapi.json, which x402 directories read.
    const jsonOption = (o, name) => {
      if (o[name] === undefined) return undefined;
      let value;
      try { value = JSON.parse(o[name]); } catch { insist(false, '--' + name + ' must be JSON'); }
      insist(value && typeof value === 'object' && !Array.isArray(value), '--' + name + ' must be a JSON Schema object');
      return value;
    };
    // A plain x402 HTTP endpoint in front of one connector, so any x402 client can pay per call without SilkBroad.
    const o = opts(args, ['bind', 'public-url', 'offer', 'description', 'x402-input-schema', 'x402-output-schema', 'x402-input-example', 'facilitator', 'connector', 'connector-cmd', 'connector-url', ...payOptions, 'pay-journal', 'pay-rpc', 'pay-rpc2', ...channelOptions], [], ['pay-mainnet']);
    checkPayOptions(o, 'pay-journal');
    required(o, 'pay');
    const channel = channelTerms(o);
    const price = credits(required(o, 'offer'), 'offer');
    insist(price > 0, '--offer must be at least 1');
    const sources = ['connector', 'connector-cmd', 'connector-url'].filter(name => o[name] !== undefined);
    insist(sources.length === 1, 'provide one of --connector PACKAGE, --connector-cmd "CMD ARGS" or --connector-url URL');
    const pkg = o.connector === undefined ? undefined : isConnectorPackage(o.connector) ? resolveConnectorPackage(o.connector) : undefined;
    insist(o.connector === undefined || pkg?.command, '--connector here takes an installed connector package with a bin');
    const payment = await testnetPayment();
    payment.resolve(o.pay, o['pay-token'], mainnet(o));
    const spawned = pkg ? await spawnConnector(pkg.command) : o['connector-cmd'] !== undefined ? await spawnConnector(o['connector-cmd'])
      : await connectConnector(o['connector-url']);
    process.once('exit', () => spawned.close());
    const x402 = await payment.serveX402({ network: o.pay, token: o['pay-token'], walletFile: o['pay-wallet'], journalFile: o['pay-journal'],
      mainnet: mainnet(o), rpc: o['pay-rpc'], rpc2: o['pay-rpc2'], connector: spawned.connector, atoms: price * payment.ATOMS_PER_CREDIT,
      bind: o.bind ?? '127.0.0.1:0', description: o.description,
      inputSchema: jsonOption(o, 'x402-input-schema'), outputSchema: jsonOption(o, 'x402-output-schema'),
      inputExample: jsonOption(o, 'x402-input-example'), facilitator: o.facilitator, channel,
      ...(o['public-url'] === undefined ? {} : { resourceUrl: o['public-url'].replace(/\/$/, '') + '/' + spawned.connector.service }),
      log: (status, data) => emit({ status, ...data }) });
    emit({ status: 'x402-listening', origin: x402.origin, resource: x402.resourceUrl, payTo: x402.payTo, service: spawned.connector.service,
      atoms: price * payment.ATOMS_PER_CREDIT });
    x402.settle?.start(Number(process.env.SILKBROAD_PAY_POLL_MS ?? 15_000));
    const stop = () => { void Promise.all([x402.close(), x402.settle?.stop()]).then(() => { x402.journal.close(); spawned.close(); })
      .catch(error => { console.error(error.message); process.exitCode = 1; }); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } else if (command === 'channel-split') {
    const o = opts(args, ['seller', ...channelOptions, ...payOptions, 'pay-rpc', 'min-atoms']);
    checkPayOptions(o, 'pay-rpc');
    required(o, 'channel');
    insist(o['min-atoms'] === undefined || o.pay !== undefined, '--min-atoms needs --pay');
    const { address, bps } = channelTerms(o);
    emit(await (await testnetPayment()).channelSplit({ terms: { seller: required(o, 'seller'), channel: address, bps },
      network: o.pay, token: o['pay-token'], walletFile: o['pay-wallet'], rpc: o['pay-rpc'],
      ...(o['min-atoms'] === undefined ? {} : { minAtoms: credits(o['min-atoms'], 'min-atoms') }) }));
  } else if (command === 'escrow-settle') {
    // #48: settle a review escrow on chain from `buy --verdict-out FILE` (or refund it after the deadline).
    const o = opts(args, ['verdict', 'pay-wallet', 'pay-rpc', 'wait-open'], [], ['refund-expired']);
    emit(await (await testnetPayment()).escrowSettle({ verdictFile: required(o, 'verdict'), walletFile: required(o, 'pay-wallet'),
      rpc: required(o, 'pay-rpc'), refund: Boolean(o['refund-expired']), waitSeconds: Number(o['wait-open'] ?? 0),
      log: (status, data) => emit({ status, ...data }) }));
  } else if (command === 'earnings') {
    const o = opts(args, ['pay-journal', 'pay-rpc']);
    const file = required(o, 'pay-journal');
    // #209: with --pay-rpc, read each escrow's state on chain so released escrows count as realized.
    const escrowOutcomes = o['pay-rpc'] === undefined ? undefined
      : await (await testnetPayment()).escrowOutcomes({ escrows: journalEscrows(file), rpc: o['pay-rpc'] });
    emit(earnings(file, { escrowOutcomes }));
  } else if (command === 'report') {
    const o = opts(args, ['key', 'subject-type', 'subject', 'reason', 'receipt', 'claim', 'offer', 'resolution']);
    insist((o.reason === 'overcharged') === (o.receipt !== undefined), '--reason overcharged needs --receipt FILE (and only it does)');
    if (o.reason === 'unresolved-claim' || o.claim !== undefined) {
      // #289: a claim the seller answered with no refund, or never answered; evidence: claim, offer, resolution.
      insist(o.reason === 'unresolved-claim' && o.claim !== undefined, '--reason unresolved-claim needs --claim FILE (and only it does)');
      const claim = readEnvelopeLine(o.claim, '--claim');
      emit(createReport(loadKey(required(o, 'key')), {
        subjectType: 'peer', subject: claim.body.job.body.seller, reason: 'unresolved-claim', claim,
        offer: o.offer === undefined ? undefined : readEnvelopeLine(o.offer, '--offer'),
        resolution: o.resolution === undefined ? undefined : readEnvelopeLine(o.resolution, '--resolution'),
      }));
      return;
    }
    insist(o.offer === undefined && o.resolution === undefined, '--offer and --resolution go with --reason unresolved-claim');
    let receipt;
    if (o.receipt !== undefined) {
      try { receipt = JSON.parse(readFileSync(o.receipt, 'utf8')); } catch { insist(false, '--receipt must be a saved receipt line from buy'); }
    }
    emit(createReport(loadKey(required(o, 'key')), {
      subjectType: o['subject-type'] ?? (receipt ? 'peer' : required(o, 'subject-type')),
      subject: o.subject ?? (receipt ? receipt.publicKey : required(o, 'subject')), reason: required(o, 'reason'), receipt,
    }));
  } else if (command === 'claim') {
    // #289: tell a seller a job went wrong, optionally asking a refund in token atoms; re-send with --claim FILE.
    const o = opts(args, ['key', 'peer', 'peer-cert', 'job', 'receipt', 'problem', 'note', 'refund', 'claim', 'claim-out']);
    const [peer] = peerList([required(o, 'peer')], o['peer-cert'] === undefined ? undefined : [o['peer-cert']]);
    let claim;
    if (o.claim !== undefined) {
      insist(['key', 'job', 'receipt', 'problem', 'note', 'refund', 'claim-out'].every(k => o[k] === undefined), '--claim FILE re-sends a saved claim and takes only --peer');
      claim = readEnvelopeLine(o.claim, '--claim');
    } else {
      insist(o.refund === undefined || /^(0|[1-9][0-9]{0,15})$/.test(o.refund), '--refund is whole token atoms');
      claim = createClaim(loadKey(required(o, 'key')), {
        job: readEnvelopeLine(required(o, 'job'), '--job'),
        receipt: o.receipt === undefined ? null : readEnvelopeLine(o.receipt, '--receipt'),
        problem: required(o, 'problem'), note: o.note ?? '', refund: Number(o.refund ?? 0),
      });
      insist(claim.body.job.body.seller === peer.id, '--peer is not the job\'s seller');
      if (o['claim-out'] !== undefined) writeFileSync(o['claim-out'], canonical(claim) + '\n', { flag: 'wx', mode: 0o600 });
    }
    const answer = await sendClaim({ origin: peer.origin, certificate: peer.certificate, claim });
    emit(answer.status === 'resolved' ? answer.resolution : answer);
  } else if (command === 'claims') {
    // #289, seller side: list the claims in --dir, or sign an answer to one (--resolve JOB_ID).
    const o = opts(args, ['dir', 'key', 'resolve', 'outcome', 'refund', 'tx', 'note']);
    const book = claimBook(required(o, 'dir'));
    if (o.resolve === undefined) {
      insist(['key', 'outcome', 'refund', 'tx', 'note'].every(k => o[k] === undefined), 'answer a claim with --resolve JOB_ID');
      for (const { jobId, claimId, claim, resolution } of book.list()) {
        emit({ jobId, claimId, buyer: claim.publicKey, problem: claim.body.problem, note: claim.body.note, refund: claim.body.refund,
          issuedAt: claim.body.issuedAt, status: resolution ? resolution.body.outcome : 'pending' });
      }
      return;
    }
    // Credits need the payment journal to add the atoms to the buyer's balance; not wired yet (#289).
    insist(['none', 'refunded'].includes(o.outcome), '--outcome must be none or refunded (send the refund first, then pass its --tx)');
    insist(o.refund === undefined || /^(0|[1-9][0-9]{0,15})$/.test(o.refund), '--refund is whole token atoms');
    const stored = book.get(o.resolve);
    insist(stored, 'no claim for that job in --dir');
    const resolution = createResolution(loadKey(required(o, 'key')), stored.claim, {
      outcome: o.outcome, refund: Number(o.refund ?? 0), tx: o.tx ?? null, note: o.note ?? '',
    });
    book.resolve(resolution);
    emit(resolution);
  } else if (command === 'trust-list') {
    const o = opts(args, ['key', 'trust', 'ttl-days'], ['trust']);
    const days = o['ttl-days'] === undefined ? MAX_TRUST_LIST_TTL / 86400 : credits(o['ttl-days'], 'ttl-days');
    insist(days >= 1 && days * 86400 <= MAX_TRUST_LIST_TTL, 'invalid --ttl-days');
    emit(createTrustList(loadKey(required(o, 'key')), o.trust ?? [], undefined, days * 86400));
  } else if (command === 'attest') {
    const o = opts(args, ['key', 'seller', 'receipt', 'request', 'output', 'method', 'score', 'evidence'], [], ['pass', 'fail']);
    const method = o.method ?? METHOD;
    insist(method === METHOD ? !o.pass && !o.fail : Boolean(o.pass) !== Boolean(o.fail),
      method === METHOD ? '--pass/--fail need a custom --method' : 'choose exactly one of --pass or --fail');
    emit(attestOutput({
      verifierKey: loadKey(required(o, 'key')), seller: required(o, 'seller'),
      receipt: await readEnvelopeFile(required(o, 'receipt')),
      request: await readEnvelopeFile(required(o, 'request')),
      output: await readBytes(createReadStream(required(o, 'output')), MAX_OUTPUT),
      method, passes: method === METHOD ? undefined : Boolean(o.pass),
      score: o.score === undefined ? null : integer(credits(o.score, 'score'), 0, 100, 'score'),
      evidence: o.evidence === undefined ? null
        : sha256(await readBytes(createReadStream(o.evidence), MAX_EVIDENCE)),
    }));
  } else if (command === 'check-attestation') {
    const o = opts(args, ['verifier', 'seller', 'receipt', 'attestation']);
    emit(checkAttestation({
      verifier: required(o, 'verifier'), seller: required(o, 'seller'),
      receipt: await readEnvelopeFile(required(o, 'receipt')),
      attestation: await readEnvelopeFile(required(o, 'attestation')),
    }));
  } else if (command === 'list' || command === 'discover') {
    const o = opts(args, ['node', 'node-cert', 'peer', 'peer-cert', 'market', 'query', ...policyOptions], ['peer', 'peer-cert', ...policyOptions], policyFlags);
    const visible = await localPolicy(o);
    if (o.market !== undefined) {
      insist(command === 'list' && o.node === undefined && o.peer === undefined, '--market goes with list, without --node or --peer');
      const { offers } = await readMarket(marketURL(o.market));
      emit(searchOffers(rankListings(offers, visible), { q: o.query ?? '', limit: Infinity }));
      return;
    }
    insist(o.query === undefined, '--query needs --market');
    // `list --peer ID@ORIGIN` without --node: that seller's own signed listings (no node of your own needed).
    const peers = peerList(o.peer, o['peer-cert']);
    insist(command === 'list' || peers.length === 0, 'discover reads your node; use --node');
    insist((o.node === undefined) !== (peers.length === 0), 'choose --node or --peer');
    const node = o.node;
    const signedBy = env => { const peer = peers.find(p => p.id === env?.publicKey); try { return Boolean(peer && checkListing(env, { peer })); } catch { return false; } };
    const listings = node === undefined ? (await offerCatalog({ peers })).filter(signedBy)
      : await getJSON(node, command === 'discover' ? LOCAL_REFERRALS : CATALOG, undefined, undefined, certFor(node, o['node-cert']));
    emit(rankListings(listings, visible));
  } else if (command === 'digest') {
    const o = opts(args, ['node', 'node-cert', 'key', 'peer', 'peer-cert', 'cap', 'text', ...policyOptions],
      ['peer', 'peer-cert', ...policyOptions], ['text-stdin', 'no-peer-transport', ...policyFlags]);
    insist(Boolean(o['text-stdin']) !== (o.text !== undefined), 'choose exactly one of --text or --text-stdin');
    const text = o['text-stdin']
      ? new TextDecoder('utf-8', { fatal: true }).decode(await readBytes(process.stdin, MAX_TEXT))
      : required(o, 'text');
    digestService.validate({ text });
    const peers = peerList(o.peer, o['peer-cert']);
    insist(peers.length > 0, 'provide an expected seller with --peer');
    const node = required(o, 'node');
    const order = {
      node, nodeCertificate: certFor(node, o['node-cert']), key: loadKey(required(o, 'key')), peers,
      cap: credits(o.cap, 'cap'), input: { text }, target: { service: DIGEST_SERVICE, ...digestService.details },
      onChunk: emit, visible: await localPolicy(o),
    };
    // #182: dial the libp2p route the seller signed into its offer by default, like buy (#107) and buy-batch (#180);
    // HTTP when the package is not installed, the offer has no route or the route is unreachable.
    const p2p = o['no-peer-transport'] ? undefined : await peerTransport({ optional: true });
    const routed = p2p && await p2p.buyOverPeerTransport(order);
    if (routed) emit({ status: 'peer-route', route: routed.route });
    emit((routed || await buyService(order)).receipt);
  } else if (command === 'buy-batch') {
    const o = opts(args, ['node', 'node-cert', 'key', 'peer', 'peer-cert', 'budget', 'cap', 'service', 'model', ...policyOptions],
      ['peer', 'peer-cert', ...policyOptions], [...policyFlags, 'no-peer-transport']);
    const peers = peerList(o.peer, o['peer-cert']);
    const node = required(o, 'node');
    const nodeCertificate = certFor(node, o['node-cert']);
    insist(peers.length > 0, 'provide an expected seller with --peer');
    const input = new TextDecoder('utf-8', { fatal: true }).decode(await readBytes(process.stdin, MAX_BATCH_INPUT));
    // #180: each job dials the offer's signed libp2p route by default, like buy (#107), mcp (#176) and gateway (#178).
    const p2p = o['no-peer-transport'] ? undefined : await peerTransport({ optional: true });
    const summary = await runBatch({
      prompts: JSON.parse(input), budget: credits(o.budget, 'budget'), jobCap: credits(o.cap, 'cap'),
      node, nodeCertificate, key: loadKey(required(o, 'key')), peers,
      service: o.service, model: o.model, visible: await localPolicy(o), onEvent: emit,
    }, async order => (p2p && await p2p.buyOverPeerTransport(order)) || buy(order));
    emit(summary);
    if (summary.status === 'unconfirmed-job') process.exitCode = 1;
  } else if (command === 'gateway') {
    const o = opts(args, ['node', 'node-cert', 'key', 'peer', 'peer-cert', 'cap', 'bind', 'pass', ...reviewOptions, ...buyerPayOptions, 'escrow-reviewer', 'escrow-seconds', ...spendOptions, ...policyOptions], ['peer', 'peer-cert', 'review-with', 'review-cert', ...policyOptions], ['no-peer-transport', 'pay-mainnet', ...policyFlags]);
    // #48: every chat completion pays into the seller's review escrow; silkbroad.escrowVerdict is for escrow-settle.
    checkAgentEscrow(o);
    const peers = peerList(o.peer, o['peer-cert']);
    insist(peers.length > 0, 'provide an expected seller with --peer');
    const node = required(o, 'node');
    // #246: the OpenAI gateway is the @silkbroad/openai-gateway package (SilkBroad/connectors); it runs over a child
    // `silkbroad mcp` with the same options, so every buyer option works unchanged.
    const gatewayPackage = findConnectorPackage(GATEWAY_PACKAGE);
    insist(gatewayPackage, 'gateway needs ' + GATEWAY_PACKAGE + ' (SilkBroad/connectors): npm install it where the node runs, or use `silkbroad mcp`');
    insist(gatewayPackage.command, GATEWAY_PACKAGE + ' must have a bin');
    loadKey(required(o, 'key'));
    const child = spawn(gatewayPackage.command[0], [...gatewayPackage.command.slice(1), '--bind', o.bind ?? '127.0.0.1:0', '--',
      process.execPath, fileURLToPath(import.meta.url), 'mcp', ...withoutBind(args)], { stdio: 'inherit' });
    const forward = signal => () => { child.kill(signal); };
    process.once('SIGINT', forward('SIGINT'));
    process.once('SIGTERM', forward('SIGTERM'));
    const [code, signal] = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (c, s) => resolve([c, s])); });
    process.exitCode = code ?? (signal ? 1 : 0);
  } else if (command === 'mcp') {
    const o = opts(args, ['node', 'node-cert', 'x402-catalog', 'market', 'key', 'peer', 'peer-cert', 'cap', 'pass', ...reviewOptions, ...buyerPayOptions, 'escrow-reviewer', 'escrow-seconds', ...spendOptions, ...policyOptions], ['peer', 'peer-cert', 'review-with', 'review-cert', ...policyOptions], ['no-peer-transport', 'pay-mainnet', ...policyFlags]);
    // #48: every buy_inference pays into the seller's review escrow and returns the reviewer's verdict for escrow-settle.
    checkAgentEscrow(o);
    const peers = peerList(o.peer, o['peer-cert']);
    insist(peers.length > 0 || o.market !== undefined, 'provide an expected seller with --peer, or --market entry');
    const marketAt = o.market === undefined ? undefined : marketURL(o.market);
    // No --node: offers come from the pinned sellers' own signed listings, so an agent needs only the one-file CLI.
    const node = o.node;
    await serveStdio(createMcpServer({
      // #191: --pass FILE sends every buy_inference as a zero-cap job on a saved subscription pass.
      ...subscriptionSettings(o),
      node, nodeCertificate: node === undefined ? undefined : certFor(node, o['node-cert']), key: loadKey(required(o, 'key')), peers,
      ...(marketAt === undefined ? {} : { market: query => readMarket(marketAt, query) }),
      x402Catalog: catalogSource(o['x402-catalog'] ?? DEFAULT_X402_CATALOG),
      cap: credits(o.cap, 'cap'), ...reviewSettings(o), pay: await buyerPay(o), ...spendLimits(o),
      // #176: buy_inference uses the offer's signed libp2p route by default, like buy (#107).
      p2p: o['no-peer-transport'] ? undefined : await peerTransport({ optional: true }),
      // #232: signed reports, trust lists and attestations rank and hide offers, as in list and buy.
      visible: await localPolicy(o),
    }));
  } else if (command === 'tunnel') {
    const o = opts(args, ['node', 'node-cert', 'key', 'peer', 'peer-cert', 'cap', 'peer-route', 'proxy-port', ...payOptions, 'pay-deposit', 'pay-credit', ...policyOptions], ['peer', 'peer-cert', ...policyOptions], ['pay-mainnet', ...policyFlags]);
    insist(o.pay === undefined || o['pay-deposit'] !== undefined, 'paid tunnels need --pay-deposit ATOMS');
    const peers = peerList(o.peer, o['peer-cert']);
    insist(peers.length === 1, 'tunnel takes exactly one --peer');
    insist(o['proxy-port'] === undefined || (/^(0|[1-9][0-9]{0,4})$/.test(o['proxy-port']) && Number(o['proxy-port']) <= 65535), 'invalid --proxy-port (0-65535)');
    // #193: without --peer-route the tunnel dials the seller's tunnel offer's first signed route.
    const node = required(o, 'node'), route = o['peer-route'], cap = credits(required(o, 'cap'), 'cap');
    const tunnels = await (await peerTransport()).tunnelOverPeerTransport({
      node, nodeCertificate: certFor(node, o['node-cert']), key: loadKey(required(o, 'key')), peer: peers[0], route, cap,
      port: Number(o['proxy-port'] ?? 0), visible: await localPolicy(o), pay: await buyerPay(o),
      onReceipt: ({ receipt, usage, up, down }) => emit({ status: 'tunnel-receipt', up, down, usage, charged: receipt.body.simulatedCharged, receipt }),
      onError: error => emit({ status: 'tunnel-error', message: error.message }),
    });
    if (route === undefined) emit({ status: 'peer-route', route: tunnels.route });
    emit({ status: 'tunnel-proxy', proxy: tunnels.proxy, offer: envelopeID(tunnels.offer), per: tunnels.offer.body.terms.per, price: tunnels.offer.body.terms.price });
    const stop = () => { tunnels.stop().catch(error => { console.error(error.message); process.exitCode = 1; }); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } else if (command === 'buy') {
    const o = opts(args, ['node', 'node-cert', 'key', 'peer', 'peer-cert', 'cap', 'prompt', 'service', 'model', 'peer-route', 'job-out', 'market', 'seller', 'review-with', 'review-cert', 'review-cap', 'attestation-out', 'input', 'grant-out', 'max-steps', 'pass', 'pass-out', ...payOptions, 'pay-max', 'pay-batch', 'pay-credit', 'pay-deposit', 'escrow-reviewer', 'escrow-seconds', 'verdict-out', ...spendOptions, ...policyOptions], ['peer', 'peer-cert', 'review-with', 'review-cert', ...policyOptions], ['prompt-stdin', 'preflight', 'session', 'subscribe', 'no-peer-transport', 'pay-mainnet', ...policyFlags]);
    checkBuyerPayOptions(o);
    // #48: pay into the seller's review escrow; the --review-with reviewer must sign verdicts as ADDR.
    insist(o['escrow-reviewer'] === undefined || (o.pay !== undefined && o['pay-max'] !== undefined && o['pay-batch'] === undefined
      && o['review-with'] !== undefined && !o.session && !o.subscribe && o.pass === undefined && o['grant-out'] === undefined),
      '--escrow-reviewer needs --pay with --pay-max and --review-with, and no batch, session, pass or --grant-out');
    insist(o['escrow-reviewer'] !== undefined || (o['escrow-seconds'] === undefined && o['verdict-out'] === undefined),
      '--escrow-seconds and --verdict-out need --escrow-reviewer');
    checkEscrowSeconds(o);
    insist(!o['no-peer-transport'] || o['peer-route'] === undefined, '--no-peer-transport cannot go with --peer-route');
    const reviewers = peerList(o['review-with'], o['review-cert']);
    insist(reviewers.length > 0 || (o['review-cap'] === undefined && o['attestation-out'] === undefined),
      '--review-cap and --attestation-out require --review-with');
    const reviewCap = reviewers.length ? credits(required(o, 'review-cap'), 'review-cap') : undefined;
    insist(Boolean(o.session) === (o['max-steps'] !== undefined), '--session and --max-steps N go together');
    insist(Boolean(o.subscribe) === (o['pass-out'] !== undefined), '--subscribe and --pass-out FILE go together');
    // Sessions and passes go over libp2p too (#184, #186); either signed receipt can be reviewed as a paid job (#174).
    insist((!o.subscribe && o.pass === undefined) || (!o.session && o['grant-out'] === undefined),
      '--subscribe and --pass cannot go with --session or --grant-out');
    insist(!o.session || o['grant-out'] === undefined, '--session cannot go with --grant-out');
    if (o.input !== undefined || o['grant-out'] !== undefined) {
      await buyInput(o, reviewers, reviewCap);
      return;
    }
    insist(Boolean(o['prompt-stdin']) !== (o.prompt !== undefined), 'choose exactly one of --prompt or --prompt-stdin');
    const prompt = o['prompt-stdin']
      ? new TextDecoder('utf-8', { fatal: true }).decode(await readBytes(process.stdin, MAX_PROMPT_CEILING))
      : required(o, 'prompt');
    const { peers, listed } = await sellersOf(o);
    // No --node: read the pinned sellers' own signed listings, so a newcomer needs no node of their own.
    insist(o.node !== undefined || reviewers.length === 0, '--review-with needs --node');
    const node = o.node, nodeCertificate = node === undefined ? undefined : certFor(node, o['node-cert']);
    const catalog = listed ?? await offerCatalog({ node, nodeCertificate, peers });
    const limits = spendLimits(o);
    if (o['peer-route'] !== undefined) {
      insist(peers.length === 1, '--peer-route takes exactly one --peer');
      const pay = await buyerPay(o), key = loadKey(required(o, 'key'));
      const result = await (await peerTransport()).buyOverPeerTransport({
        node, nodeCertificate, catalog, key, peer: peers[0], route: o['peer-route'],
        cap: credits(o.cap, 'cap'), prompt, service: o.service, model: o.model, onChunk: emit, visible: await localPolicy(o),
        pay, ...limits, preflight: Boolean(o.preflight), ...sessionSettings(o), ...subscriptionSettings(o),
      });
      savePass(o, result);
      saveJob(o, result);
      emit(result.receipt);
      await buyReviewOf(o, result, { node, nodeCertificate, key, reviewers, cap: reviewCap, pay, ...limits });
      return;
    }
    // #107: by default a plain prompt buy dials the libp2p route the seller signed into its offer when the
    // peer transport package is installed; HTTP when it is not, when the offer has no route, or with HTTP-only options.
    const p2p = o['no-peer-transport'] ? undefined : await peerTransport({ optional: true });
    const pay = await buyerPay(o), key = loadKey(required(o, 'key'));
    if (p2p) {
      const result = await p2p.buyOverPeerTransport({
        node, nodeCertificate, catalog, key, peers,
        cap: credits(o.cap, 'cap'), prompt, service: o.service, model: o.model, onChunk: emit, visible: await localPolicy(o), pay, ...limits, preflight: Boolean(o.preflight),
        ...sessionSettings(o), ...subscriptionSettings(o),
      });
      if (result) {
        emit({ status: 'peer-route', route: result.route });
        savePass(o, result);
        saveJob(o, result);
        emit(result.receipt);
        await buyReviewOf(o, result, { node, nodeCertificate, key, reviewers, cap: reviewCap, pay, ...limits });
        return;
      }
    }
    const result = await buy({
      node, nodeCertificate, catalog, key, peers,
      cap: credits(o.cap, 'cap'), prompt, service: o.service, model: o.model, onChunk: emit, visible: await localPolicy(o),
      preflight: Boolean(o.preflight), pay, ...sessionSettings(o), ...subscriptionSettings(o), ...limits,
    });
    savePass(o, result);
    saveJob(o, result);
    emit(result.receipt);
    await buyReviewOf(o, result, { node, nodeCertificate, key, reviewers, cap: reviewCap, pay, ...limits });
  } else {
    throw new Error('unknown command; see --help');
  }
}
// entry (every known public entry node) or a directory's own URL; the port may be left out for https.
const withPort = url => /^https:\/\/[^/:]+\/?$/.test(url) ? url.replace(/\/$/, '') + ':443' : url;
const directories = text => text === 'entry' ? ENTRY_NODES.map(({ origin }) => withPort(origin)) : [withPort(text)];
const marketURL = text => directories(text)[0];
function jsonObject(text, name) {
  let value;
  try { value = JSON.parse(text); } catch { insist(false, '--' + name + ' must be a JSON object'); }
  insist(value && typeof value === 'object' && !Array.isArray(value), '--' + name + ' must be a JSON object');
  return value;
}
// Who buy may buy from: the pinned --peer sellers, or the one --seller KEY as a --market directory lists it. The key is
// always named, so a stranger cannot take a sale by listing the same service cheaper.
async function sellersOf(o) {
  insist((o.market === undefined) === (o.seller === undefined), '--market and --seller KEY go together');
  if (o.market === undefined) {
    const peers = peerList(o.peer, o['peer-cert']);
    insist(peers.length > 0, 'provide an expected seller with --peer, or --market entry --seller KEY');
    return { peers };
  }
  insist(o.peer === undefined && o.node === undefined, '--market replaces --peer and --node');
  const { offers, peers } = await readMarket(marketURL(o.market), { seller: o.seller, service: o.service });
  insist(offers.length > 0, 'that seller has no live offer' + (o.service === undefined ? '' : ' for ' + o.service) + ' in this market');
  return { peers, listed: offers };
}
// buy --session --max-steps N (#104): at most N steps of a per-second session offer; prints each signed step.
function sessionSettings(o) {
  if (!o.session) return {};
  return {
    maxSteps: credits(o['max-steps'], 'max-steps'),
    onUsage: (envelope, usage) => emit({ status: 'session-usage', step: envelope.body.step, ...usage, simulatedCharged: envelope.body.simulatedCharged }),
  };
}
// buy --subscribe --pass-out FILE buys a subscription and saves its signed pass; buy --pass FILE uses it (#105).
function subscriptionSettings(o) {
  if (o.pass === undefined) return o.subscribe ? { subscribe: true } : {};
  let pass;
  try { pass = JSON.parse(readFileSync(o.pass, 'utf8')); } catch { insist(false, '--pass must be a saved pass file'); }
  return { pass };
}
function savePass(o, result) {
  if (!o.subscribe) return;
  writeFileSync(o['pass-out'], canonical(result.pass) + '\n', { flag: 'wx', mode: 0o600 });
  emit({ status: 'pass-saved', file: o['pass-out'], expiresAt: result.pass.body.expiresAt });
}
// buy --service SVC --input JSON: any connector's service (#101); --grant-out buys a side-delivery
// offer (#103), sends a one-time public key with the input and saves the opened grant, never printing it.
async function buyInput(o, reviewers, reviewCap) {
  insist(o.prompt === undefined && !o['prompt-stdin'], '--input replaces --prompt');
  // #168: --input goes over libp2p like a prompt: --peer-route, or the offer's own route by default. A sealed
  // --grant-out delivery goes too (#172): only the buyer's one-time key opens it. Sessions and passes go too (#184, #186).
  const httpOnly = o['no-peer-transport'];
  // A sealed grant only opens with the buyer's one-time key, so a reviewer could not check it (#166).
  insist(reviewers.length === 0 || o['grant-out'] === undefined, '--review-with cannot review a sealed --grant-out result');
  const service = required(o, 'service');
  insist(o.model === undefined, '--model is for inference; put service settings in --input');
  let input;
  try { input = JSON.parse(required(o, 'input')); } catch { insist(false, '--input must be a JSON object'); }
  insist(input && typeof input === 'object' && !Array.isArray(input), '--input must be a JSON object');
  insist(!Object.hasOwn(input, GRANT_KEY_FIELD), '--grant-out adds ' + GRANT_KEY_FIELD + ' itself');
  const side = o['grant-out'] !== undefined;
  const pair = side ? grantKeyPair() : undefined;
  if (side) input = { ...input, [GRANT_KEY_FIELD]: pair.publicKey };
  const { peers, listed } = await sellersOf(o);
  // No --node: read the pinned sellers' own signed listings, so a newcomer needs no node of their own.
  insist(o.node !== undefined || reviewers.length === 0, '--review-with needs --node');
  const node = o.node, nodeCertificate = node === undefined ? undefined : certFor(node, o['node-cert']), key = loadKey(required(o, 'key'));
  const catalog = listed ?? await offerCatalog({ node, nodeCertificate, peers });
  const pay = await buyerPay(o), limits = spendLimits(o);
  // Side delivery buys only offers that say so; on-protocol buys never take one by accident.
  const target = side ? { service, delivery: 'side' } : { service };
  if (o['peer-route'] !== undefined) insist(peers.length === 1, '--peer-route takes exactly one --peer');
  const p2p = httpOnly ? undefined : await peerTransport({ optional: o['peer-route'] === undefined });
  if (p2p) {
    const result = await p2p.buyOverPeerTransport({
      node, nodeCertificate, catalog, key, peers, route: o['peer-route'], cap: credits(o.cap, 'cap'),
      input, target, onChunk: side ? () => {} : emit, visible: await localPolicy(o), pay, ...limits, preflight: Boolean(o.preflight),
      ...sessionSettings(o), ...subscriptionSettings(o),
    });
    if (result) {
      if (o['peer-route'] === undefined) emit({ status: 'peer-route', route: result.route });
      savePass(o, result);
      saveJob(o, result);
      if (side) saveGrant(o, result, pair);
      emit(result.receipt);
      await buyReviewOf(o, result, { node, nodeCertificate, key, reviewers, cap: reviewCap, pay, ...limits });
      return;
    }
  }
  const result = await buyService({
    node, nodeCertificate, catalog, key, peers, cap: credits(o.cap, 'cap'),
    input, target, onChunk: side ? () => {} : emit, visible: await localPolicy(o), preflight: Boolean(o.preflight), pay,
    ...sessionSettings(o), ...subscriptionSettings(o), ...limits,
  });
  savePass(o, result);
  saveJob(o, result);
  if (side) saveGrant(o, result, pair);
  emit(result.receipt);
  await buyReviewOf(o, result, { node, nodeCertificate, key, reviewers, cap: reviewCap, pay, ...limits });
}
// Opens the sealed grant with the one-time key and saves it (mode 0600) without printing it.
function saveGrant(o, result, pair) {
  insist(result.receipt.body.outputHash === sha256(Buffer.from(result.output)), 'receipt does not cover the sealed grant');
  const grant = openGrant(JSON.parse(result.output), pair.privateKey);
  writeFileSync(o['grant-out'], JSON.stringify(grant, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  emit({ status: 'grant-saved', file: o['grant-out'], kind: grant.kind, expiresAt: grant.expiresAt });
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
