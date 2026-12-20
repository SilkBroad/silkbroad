# SilkBroad: architecture and first milestones

## Product invariants

SilkBroad is a permissionless two-sided market, launching with AI inference for autonomous agents. A buyer can advertise unmet demand as well as find a seller; a seller can fulfill using owned compute, another seller or an upstream service, and buyers see one kind of offer either way (there is no separate reseller role; decision 2026-12-13). The protocol conveys declared claims and commercial terms, without endorsing results or constraining business models. Listings are free. There is no mandatory account, stake, proprietary token, operator, verifier, moderation authority, or replica of a global order book.

Keep the core small: signed expiring advertisements, local discovery and selection, an accepted request/agreement, direct delivery, replaceable settlement, and signed assertions. Types such as model, streaming and token pricing belong in adapters. Advertised demand does not imply collateral. Official clients can hide or warn based on signed reports and their own policy; a signature identifies the reporter, not whether a claim is true. No global censorship, reputation oracle, or arbitrarily authoritative signed report.

## Open economy core (decision, 2026-12-14)

Every service is a connector on one core: running a model, reselling an API, selling proxy bandwidth, GPU or cluster time, an eSIM API or ad inventory. The core carries signed terms and signed usage and never names a service type. The seller meters (per job, per unit such as request, token or byte, per second, or per subscription period) and signs usage into its receipts; the charge is price times quantity and never above the buyer's signed cap. The core does not prove a count: buyers bound their exposure with caps, prepaid credit and spend limits, and overcounting is answered by signed reports and paid reviews (milestone F). Each offer declares on-protocol delivery (the result flows over SilkBroad) or side delivery (the result is an access grant sealed to the buyer, and traffic then goes directly). Tradeoff: seller metering is trust-on-reputation rather than verified, which keeps the core small and lets any business model plug in. Plan: milestone H, #100-#108.

Advertising and ignoring are equally permissionless (decision, 2026-12-14): there is no protocol-wide definition of spam and no node must propagate somebody else's messages. Each node picks what it keeps (`--accept`) and what it relays (`--relay`); filtering, reputation and attestation are optional services such as trust lists, not core rules (#114, #115).

## First cut

- Prove message exchange using independently keyed local peers and an explicit, replaceable peer list. This is not open Internet peer discovery; validate reachability, transport security, bootstrap diversity, bounded amplification and peer churn before a wider network.
- Separately prove buyer discovery and streamed delivery with deterministic test inference and no billable provider. Handle untrusted input, expiration, replay as applicable, payload limits, cancellations and unsuccessful or truncated delivery. Keep prompts and outputs private to the connection; real deployments need authenticated encryption and an explicit policy for upstream forwarding.
- Signed messages stay under 8 KB. A job input over 4 KB travels beside the signed job as `{ job, input }`; the job signs only `inputHash` (SHA-256 of the canonical input), with a protocol ceiling of 1 MB. The libp2p route and quoted jobs carry inline input only (#63).
- Later evaluate libp2p against the needed transport and discovery behavior, rather than binding protocol signatures or commercial terms to the network stack. [Go libp2p](https://github.com/libp2p/go-libp2p) is a reuse candidate.
- Use no mandatory central catalog or service gateway even in the eventual design. Do not equate a test that bypasses a catalog on localhost with proof of independent Internet operation.

## Settlement decision: test the existing single-seller path first

Research the unchanged [x402 EVM batch-settlement scheme](https://github.com/x402-foundation/x402/blob/main/specs/schemes/batch-settlement/scheme_batch_settlement_evm.md) on Base Sepolia with test USDC (or a deterministic local EVM). Its documented cap, cumulative signed voucher, escrow, claim, refund and timed-withdraw primitives are close to the intended model. [Deployment inventory](https://github.com/x402-foundation/x402/blob/main/contracts/evm/README.md#batch-settlement) and [Circle's test-token inventory](https://developers.circle.com/stablecoins/usdc-contract-addresses) are starting points, not deployment verification, audit evidence, or permission to move funds. Pin exact upstream revisions, deployed bytecode/code hashes and token/domain settings before a test. Confirm that deposit, seller claim and buyer exit can complete without trusting a SilkBroad-operated facilitator; separate discovery identity keys from settlement keys.

Keep payment logic behind an adapter and use integer amounts in named atomic units. Bind the agreed chain, token, payer/payee, amount/cap and expiry. Verify cumulative amounts, replay/domain separation, escrow exhaustion, concurrent use, expiry, failed or partial streams, interrupted facilitator and unilateral recovery. Distinguish observed funding, off-chain authorization, and finalized settlement. A voucher authorizes its entire signed cumulative ceiling; it is not proof of delivery or an on-chain rule requiring a lower usage-based charge. Unclaimed vouchers may lose backing after timed withdrawal. Start at one tiny fixed price, serialize commitments per channel, and verify both buyer and seller exits with the facilitator disabled. A local simulator must never be treated as money or a promise of enforceability.

The standard EVM x402 flow uses a single receiver for a channel. Do not claim that it automatically distributes a 3% SilkBroad fee or pays an independent verifier. Prove a seller-only transaction first, without custom financial contracts. Keep 3% as an economic model; verify fee and optional verification arrangements separately. [Antseed](https://github.com/antseed/antseed) is useful prior art for capped cumulative channels and peer trading. It is GPL-3.0 and has its own settlement incentives; do not copy code or adopt that rail by default. Verify any reuse and licensing separately. Base remains provisional pending measured cost, reliability and recovery.

## Milestones and evidence

1. M0: two separately keyed peers exchange signed messages; tests reject bad signatures, expired ads and mismatched claims.
2. M1: buyer discovers a seller, requests a test model and observes a streamed result; check cancellation, wrong terms and partial streams through the runnable entry point.
3. M2: demonstrate capped on-chain test settlement and independent recovery with existing reviewed primitives; no real funds. Report seller receipt and do not count a fee until it actually works.
4. M3–M5: prove competing sellers answer demand, independent optional verification, and agent-operated buying and sellers that source supply from others.
5. M6: independent parties trade and settle with all founder infrastructure offline. Demonstrate a non-inference adapter without changing the generic protocol. No production or funds without explicit approval.

Use reviewable milestones with automated acceptance tests. Repositories (2026-12-14): the protocol specification lives in SilkBroad/spec and changes there first; contracts live in SilkBroad/contracts; this repository is the reference node, CLI and connectors, and splits further only when a part grows (#121-#127). Do not add a service or component merely to model an eventual market participant.
