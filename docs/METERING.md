# Metering

SilkBroad never names a service type in its core. A seller prices an offer per **job**, per **second**,
or per a **unit** it counts itself (`unit:request`, `unit:token`, `unit:byte`, `unit:gb`, ...), and signs
the count into the job's receipt. The charge is `price x quantity` and never more than the job's signed
cap (`maxCredits`), so a buyer always knows its worst case before it sends a job.

```text
offer terms   { unit: "simulated-credit", per: "unit:token", price: 2 }
receipt       { ..., usage: { per: "unit:token", quantity: 41 }, simulatedCharged: 82 }
```

Fixed-price offers (`{ unit: "simulated-credit/job", price }`, no `usage` in the receipt) still work.

## Who counts

- `unit:byte`: the node counts delivered output bytes.
- `second`: the node counts elapsed seconds, rounded up, and ends the job when the cap is used up.
- `job`: one unit per job.
- Any other `unit:NAME`: the connector calls `meter.add(n)` (the third argument of `stream`) before it
  yields what it counted. With `serve --upstream-openai --per unit:token` the upstream's own prompt and
  completion token counts are billed.

When the next units would pass the buyer's cap, the node stops the connector and still ends the job
with a signed receipt for what was delivered: service stops when payment stops.

## Sessions

A per-second offer with `details.step` (`serve --per second --step S`, 1-600) is a session: every S
seconds the seller signs an interim frame on the job stream, so the buyer sees what it owes as it goes.

```text
usage         { requestHash, step: 3, usage: { per: "second", quantity: 30 }, simulatedCharged: 30 }
```

The buyer checks each frame (next step, price x quantity, within the cap, never going back) and that the
final receipt bills at least the last interim quantity. The session ends at the cap or when the buyer closes it.

`buy --service SVC --input JSON --session --max-steps N` buys only session offers and signs a job cap of
price x step x N (never above `--cap`), so the seller stops after N steps, or sooner if `--cap` runs out.
It prints one `session-usage` line per signed step, then the receipt.
[examples/connectors/heartbeat.mjs](../examples/connectors/heartbeat.mjs) is a session connector to try it with.

## Subscriptions

`serve --offer P --per period --period S` sells access for S seconds at price P (details.period). The
paid job's stream ends with a signed `pass` (buyer key, service, issuedAt, expiresAt = issuedAt + S), sent
only after the job is journaled as delivered, then the receipt (usage `{ per: 'period', quantity: 1 }`).
A later job sends the pass in the `x-silkbroad-pass` header instead of a payment, signs a zero cap, and the
seller checks signature, buyer, service and expiry; the receipt bills `quantity: 0`. A plain `buy` never
takes a subscription offer. `buy --subscribe --pass-out FILE` buys one; `buy --pass FILE` uses it
(test/subscription.test.mjs). `--pass-jobs N` caps one pass at N jobs (details.passJobs); the seller counts
accepted jobs per pass and answers job N + 1 with 429 `pass_exhausted`, and `buy` tells you to `--subscribe` again.
With `--pay`, a subscription is metered like any `--per` offer: the buyer pays the pass with
`--pay-deposit ATOMS` (`--pay-max` is refused with that hint), and pass jobs send no payment.

## Trust

The core does not prove a count. Buyers bound exposure with per-job caps (and, later, prepaid credit and
spend limits, #104 #108), and answer overcounting with signed reports and paid reviews of the receipt.

## Try it

```text
silkbroad serve --key seller.key --offer 1 --per unit:byte --peer BUYER@http://127.0.0.1:PORT
```

Paid metered offers need a payment hook that supports metering (`metered: true`): its `authorize` returns
`{ limit }`, the credits the job may use (e.g. the buyer's prepaid balance), and the node stops the job there;
`delivered` gets the metered `charged` amount to spend. A session thus ends when credit runs out, with a
receipt for the steps used (test/session-credit.test.mjs). The Base Sepolia hook and `serve --pay` do not
support metering yet, and quote-required mode keeps fixed prices.
