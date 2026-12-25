# First paid job on Base Sepolia

`pay.mjs` in this directory buys one inference job and pays for it with one
test-USDC transfer from the buyer's wallet to the seller's wallet. It is the
fixed-price smoke test from the README's first milestone. Escrow, cumulative
vouchers, batching, fees and verifier payments are deliberately not part of it.

**Status: rehearsed on a local chain only. It has not yet been run on Base Sepolia.**

## How it pays

The payment is one [EIP-3009](https://eips.ethereum.org/EIPS/eip-3009)
`transferWithAuthorization` on the token itself, the same primitive the x402
"exact" scheme uses. There is no SilkBroad contract and no facilitator.

1. The buyer discovers the seller's signed offer and builds the signed job.
2. The buyer signs an authorization for exactly the job price (1 credit = 1,000
   atoms, so the 3-credit demo job is 0.003 test USDC), payable only to the
   seller. Its nonce is derived from the job's hash, so the token itself refuses
   to pay the same job twice.
3. The seller checks the authorization, delivers through the normal signed
   protocol, and the buyer verifies the receipt.
4. The seller submits the authorization and pays the gas.
5. The run passes only when the transfer is in a finalized block that is still
   canonical on two independent RPC endpoints, the transaction made exactly the
   expected transfer, and the journal holds exactly one finalized record for
   the job.

The journal is a SQLite file. Each job has one row that only moves forward:
`signed`, `delivered`, `submitted`, `finalized`. Rerunning with the same
journal resumes an unfinished payment and never signs a second one. A job that
was dispatched without a verified receipt is never paid.

## Run it

This directory is its own small package so the root project stays free of
dependencies. Its one dependency is `viem`, pinned exactly.

```sh
cd integration/testnet-payment
npm install
node wallet.mjs /private/dir/buyer.evmkey    # prints the address
node wallet.mjs /private/dir/seller.evmkey
# fund: test USDC to the buyer, a little test ETH to the seller
node pay.mjs --chain 84532 \
  --rpc https://sepolia.base.org --rpc2 https://base-sepolia-rpc.publicnode.com \
  --buyer-wallet /private/dir/buyer.evmkey --seller-wallet /private/dir/seller.evmkey \
  --journal /private/dir/payments.sqlite
```

Output is one JSON line per step, ending in `PASS` or `FAIL`. The script only
accepts chain 84532 (Base Sepolia, Circle's listed test USDC) or 31337 (local
Anvil with `--token`), and caps a run at 10,000 atoms. Before signing it checks
the chain ID on both endpoints, that the token has code, 6 decimals and an
EIP-712 domain matching its on-chain separator, and both wallets' balances.

Keep wallet files and the journal outside the repo. Use disposable test-only
wallets; never a wallet that holds real funds.

## Paying with our own test token

Circle's test USDC only comes from Circle's faucet or Coinbase's, and neither
was usable for the first run. `MockUSDC` is a valueless token named
"SilkBroad Test Dollar" with the same EIP-3009 transfer the script uses. Its
source lives in [SilkBroad/contracts](https://github.com/SilkBroad/contracts)
(`src/MockUSDC.sol`). `MockUSDC.bin` here is a vendored copy of that repo's
`build/MockUSDC.bin` (with `approve` and `transferFrom`, solc 0.8.28, optimizer on),
whose CI checks it matches the source. Deploy it once with a wallet that
has test ETH, minting to the buyer, then pass its address as `--token`:

```sh
node deploy-test-token.mjs --chain 84532 --rpc https://sepolia.base.org \
  --deployer-wallet /private/dir/seller.evmkey --holder BUYER_ADDRESS
```

The run's output records `tokenKind` as `own-test-token` or `circle-test-usdc`
so the two are never confused. A pass with our own token shows the payment path
works on Base Sepolia; it is not a test-USDC payout.

## Local rehearsal

`npm test` here always tests the authorization binding and the journal. It is
not part of the root `npm test`. With `SILKBROAD_ANVIL` (path to Anvil) it also deploys the committed
`MockUSDC.bin` and runs the whole script against a local chain and
checks the balances and that a second run does not pay again.

## Limits

- The seller in this script is the mock echo adapter. Pass a real model through
  the existing seller options in a later step.
- The authorization travels inside one script, not yet over the wire between
  two operators.
- The buyer pays the full fixed price up front in trust terms: a seller holding
  the authorization could submit it without delivering. That is the accepted
  trade-off of the x402 exact scheme for tiny fixed prices.
- This does not replace a separate batch-settlement gate, which is still unperformed.

## Over the wire (issue #13)

`wire.mjs` moves the authorization into the job request. A paid offer carries
`details.payment` (scheme `exact-eip3009`, chain, token, payTo, atomsPerCredit) in its signed
listing. The buyer signs one EIP-3009 authorization for the offer price, nonce bound to the job
ID, and sends it in the `x-silkbroad-payment` header. The seller node checks it before running
the job (402 otherwise), journals it, records delivery before sending the receipt, and the
receipt says `settlement: exact-eip3009`. `serve`/`buy --pay` and `serve --pay-rpc` use it.

## Review escrow (issue #48)

`serve --pay ... --escrow CONTRACT --escrow-reviewer ADDR [--escrow-reviewer ADDR2] [--escrow-max-seconds S]` adds
`escrow: { contract, reviewers, maxSeconds }` to a fixed-price offer (spec `payment.md`, Review escrow). A buyer may then
pay one job into that [ReviewEscrow](https://github.com/SilkBroad/contracts) contract: the authorization goes to the
contract with nonce = escrow id, and the payment names a listed reviewer and a deadline. The seller refuses anything
else with 402 before running the job, journals it, and after delivery `--pay-rpc` submits `open(terms, authorization)`
instead of a transfer. The reviewer's verdict then releases the payment to the seller or refunds the buyer. Escrow
runs use the test token `0x7c2c473fe8587491e8c1acb74c30bb9ed022e620` (it has `transfer`, so the escrow can pay out).

## Batching (issue #66)

`serve --pay-batch K` adds `prepayJobs: K` to the offer. `buy --pay-batch N --pay-credit FILE`
then signs one authorization for up to min(N, K) jobs; that job runs on it, and later jobs from
the same buyer key send `{ credit: true }` and draw on the prepaid balance in the seller's journal.
One on-chain transfer pays for N jobs. The buyer risks at most N-1 prepaid jobs (a failed job drops
its local view of the credit); the seller never extends credit. A job that is authorized but not
delivered gives its credit back. Every job on a batching offer returns an `x-silkbroad-credit`
header with the atoms left for that buyer key; the buyer stores it, so a lost or stale credit file
heals on the next job and no prepaid credit is stranded.
`gateway` and `mcp` take the same `--pay ... --pay-max --pay-batch N --pay-credit FILE`, so an
agent on the OpenAI API or MCP pays per batch too; give each running process its own credit file.

`live-batch.mjs --wallets DIR --journal FILE [--jobs N] --rpc URL --rpc2 URL` runs N one-shot buys on one
prepaid authorization against Base Sepolia and waits until the seller's single transfer is finalized.
Without `--rpc` it stops at delivery (that mode runs in `npm test`).

`live-tunnel.mjs --wallets DIR --journal FILE [--deposit ATOMS] --rpc URL --rpc2 URL` sells one metered byte
tunnel (`serve --tunnel-* --pay`, no `--offer` needed) to `silkbroad tunnel --pay-deposit`, sends one HTTP
request through it and waits until the seller's deposit transfer is finalized. It needs
`integration/peer-transport` installed; without `--rpc` it stops at delivery (run by that package's checks).

## Plain x402 endpoint

`silkbroad x402` sells one connector to any [x402](https://x402.org) client, with no SilkBroad client on the buyer side:

```sh
silkbroad x402 --offer 2 --connector @silkbroad/connector-embeddings \
  --pay base --pay-token 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 --pay-mainnet \
  --pay-wallet seller.evmkey --pay-journal x402.sqlite --pay-rpc https://mainnet.base.org \
  --bind 127.0.0.1:8402 --public-url https://HOST
```

`POST /SERVICE` without payment answers 402 with x402 v2 `exact` requirements (also in the `PAYMENT-REQUIRED`
header; `GET /` lists them). The client retries with `PAYMENT-SIGNATURE` (v2) or `X-PAYMENT` (v1). The seller checks
the EIP-3009 authorization itself (payee, exact amount, token, chain, window, unused nonce; with `--pay-rpc` also the
payer's balance), runs the job, journals the authorization and settles it on chain after delivery, paying the gas.
No facilitator and no account. A job that fails is never submitted. The seller carries the risk that a payer empties
the wallet between the call and settlement; at $0.002 a call that is accepted.

## One paid x402 call from a seller wallet

A facilitator Bazaar (PayAI) lists a resource only after one payment settled through it. `pay-once.mjs` makes that
payment: it can first swap a little of the wallet's ETH to USDC (Uniswap v3 on Base, at most 0.0001 ETH, minimum out
3% under the quote), then pays one x402 call (at most 10,000 atoms, $0.01) and prints the hashes. Real funds: run it
once, deliberately, where the key lives.

```
node pay-once.mjs --key /secret/key --url https://HOST/x402/embeddings/bge-small-v1 \
  --body '{"text":"hello"}' --swap-eth 0.00002
```

## Channel split

`split.mjs` computes and pays out the payment split of a sales channel (`--channel`, `silkbroad channel-split`); see
[docs/CHANNEL-FEES.md](../../docs/CHANNEL-FEES.md). Live on Base Sepolia on 2026-12-25 with test token
`0xb609e99255dfebefcc68ef19c065c027d5cc9183`, at 300 basis points:

| Sale | Paid into the split | Payout | Seller | Channel |
| --- | --- | --- | --- | --- |
| 3 calls of `silkbroad x402` by the stock `@x402/fetch` client | 30,000 atoms | `0xc4c23cdb2a8c475f1966d198547625db5a6ec4023a551f325c4312a7d5cf9741` | 29,098 | 898 |
| 3 jobs of `silkbroad serve` on one prepaid authorization | 9,000 atoms | `0xf489c39b8a208d648aa649f292a152a63ca43bf29bc7e56429ffb101645fd034` | 8,730 | 270 |

The contracts keep a few atoms back to save gas (one in the split, one per recipient).
