# Private offline support-routing input gate

Preparation from draft `2f45c3c5f3b4c93de5cdcf2b88b810dfba2c4e44` and
the proposed pilot scope.
No customer data, model execution, endpoint, download, cluster/Mac access,
publication, spending or routing action is part of this fixture.

`cases.json` contains eight authored synthetic tickets. `labels.json` is a
separate answer key fixed before candidate outputs: two billing, two technical,
two account and two ambiguous review cases, with quoted factual bases.
The key is independent of candidate/model outputs; it has **not** received a
second-person label audit or workflow-owner ratification. Neither labels nor
self-test answers belong in a future model's prompt.

## Offline commands

From the repository root:

```sh
node --test --test-concurrency=1 integration/pilot-quality/score.test.mjs
node integration/pilot-quality/fixture.mjs
node integration/pilot-quality/score.mjs \
  --outputs integration/pilot-quality/selftest-valid.json \
  --reviews integration/pilot-quality/selftest-reviews.json
```

The last command is a **manufactured scorer self-test**, not a model result.
The review file is an explicit test oracle, not an independent human review.
Every report says model execution, workflow utility and demand are unestablished.
The top-level gate scores the supplied rows. A one-seller run reports
`twoSellerComparison: insufficient-sellers`; synthetic pairs are marked
`synthetic-selftest-only` and are not a candidate comparison.

Omitting `--reviews` leaves eight otherwise-correct answers pending; it never
turns an unreviewed reason into “zero fabricated reasons.” Exit codes are
0 fixture gate pass, 1 fixture gate fail, 2 invalid input, 3 reason review pending,
64 invalid arguments. No command submits or retries work.

## Input and output contract

Send only each exported `prompt` string in a later separately approved run,
not its JSON wrapper, case ID or answer key. Instructions plus ticket are
390–428 UTF-8 bytes here, below the existing 512-byte request limit.
The exporter verifies the whole prompt with the existing inference validator.

The complete raw response, including JSON punctuation and whitespace, must
fit 256 UTF-8 bytes. It must be one JSON object with exactly string fields
`queue` and `reason`; queue is billing/technical/account/review. The reason
has 1–12 words, counted by Unicode whitespace splitting. JSON whitespace,
field order and ordinary escapes are accepted. Invalid UTF-8, BOM, duplicate
keys (including escaped names), fences, trailing prose, extra fields and
unpaired surrogates fail. There is no repair, truncation or default answer.

A result file has `kind: "synthetic-selftest"` or `"candidate-outputs"`, and
`results`: records containing only `seller` (opaque alias), `caseId` and
`output` (the exact raw response **string**, not a parsed object). At most two
seller aliases and sixteen unique records are accepted. Each seller needs
all eight cases. Missing, duplicate or unknown cases fail; no missing output
is filled in. These file bounds cannot prove how many real jobs were sent.

## Separate label and reason rubric

- Billing: charges, invoices or tax arithmetic; technical: software failure;
  account: sign-in or profile access. These are draft labels for human approval.
- Use review if multiple queues plausibly apply or the ticket lacks enough
  information. Both ambiguous cases must remain review.
- Score each seller separately: eight schema-valid outputs, at least seven
  matching labels and both ambiguous labels correct. Do not average sellers.
- A separate reviewer checks every reason against the ticket, blinded to seller
  identity. Equivalent factual paraphrases are allowed; canned wording is not
  required. Invented causes, amounts, account state, completed actions or
  promises are unsupported. Uncertainty stays pending, not supported.
- All eight reasons must be reviewed, with zero unsupported reasons. The scorer
  does not infer factual correctness from a correct queue or detect it by keywords.

Separate reviews contain `kind`, an opaque `reviewer` alias and `reviews` with
only seller/caseId/outputHash/verdict. Verdict is supported/unsupported/uncertain;
outputHash is SHA-256 of the exact raw UTF-8 response, including whitespace.
A changed response invalidates its prior verdict. Test reviews can grade only
self-tests. Candidate reviews require `kind: "independent-reason-review"`.
That declaration is not authenticated: the tool cannot prove who reviewed or
that a claimed model/receipt is genuine. Reports omit tickets and raw reasons.

## Evidence still missing before a usefulness claim

| Missing owner evidence | Required later record |
| --- | --- |
| Willing workflow owner and approved task | Owner-approved non-sensitive workload, taxonomy, independently ratified labels/rubric and human-routing approval; synthetic preparation is not customer work. |
| Suitable already-authorized models and sellers | Actual task-capable model/weights/version/settings per separately pinned seller; compatible target alias/execution and declared terms. Alias equality, mock output and the tiny demonstration model do not establish task quality. No model is selected here. |
| Bounded blinded execution | At most eight cases once per seller, sixteen actual serial submissions maximum; selection/terms before dispatch, request/output/receipt bindings, exact raw outputs and defects. Stop on the first unconfirmed result or permission/privacy issue; no automatic retry, score-repair run or extension. |
| Independent reason review | Real reviewer verdicts bound to raw-output hashes, with corrections recorded as defects rather than changing labels to fit outputs. A signed receipt proves neither semantic correctness nor zero fabricated claims. |
| Workflow benefit | The owner's recorded existing-workflow baseline and measured review/correction time, at least the proposed 25% reduction with no accepted-quality loss. Scorer runtime and synthetic speed are not that baseline. |
| Voluntary return/choice | The owner freely requests another approved batch of their own work and records seller choice/switching reasons. Scripted repetition, simulated prices, stated willingness to pay and transport receipts establish neither demand nor revenue. |

Keep this lane parked until the workload/model owner decisions and execution
authority exist. The private mock-cluster result and aggregate protocol checks
remain separate evidence. This folder supplies no model runner, workflow
scheduler, endpoint configuration, payment action or real-world outcome.
