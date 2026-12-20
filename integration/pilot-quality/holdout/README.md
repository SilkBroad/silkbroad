# Frozen private routing holdout

This is a fresh authored synthetic holdout from private draft
[`65c01a81c53401a610c13e8215ced8756c9fcf70`](https://github.com/SilkBroad/silkbroad/commit/65c01a81c53401a610c13e8215ced8756c9fcf70).
It adds no protocol, inference runner, service, route or payment behavior.
The original eight tickets, labels and self-test answers were not used to
author it. No prior raw model outputs or follow-up runner tuning were inspected,
and no inference was run. No live data or external service is involved.

Eight distinct tickets live in `inputs/tickets.json`: six clear cases balanced
two each across billing, technical and account, plus two review cases (multiple
applicable queues and insufficient information). The separate
`key/answer-key.json` records quoted factual bases and an independent
justification for every choice. Independence means authored without candidate
outputs; it does not mean second-person audit or workflow-owner ratification.
There is no canned expected response or required exact reason wording.

The key, this README and the test oracle are evaluator material. Do not send
them to a model or the separate format-feasibility/tuning process. Do not use
holdout results to repair prompts, labels or runner settings and then rescore
the same cohort as fresh held-out evidence.

## Freeze and input checks

Corpus freeze time: **2026-12-04T22:39:59.103Z**, before candidate evaluation.

| Frozen artifact | SHA-256 |
| --- | --- |
| Exact `freeze.json` bytes | `6eb4484821e0d445ef0b01167c04a1e8f1eff206160375f85c04dbfaf813eee1` |
| Input file | `4ff6bcced7555d6fd06879dafef04e50ea95ae26253791cf4c7924573f4ed2e6` |
| Separate answer key | `d0318758fa13f4024de3ea20b711a7ac6317554f322496f8cd94e855209afb3f` |

`freeze.json` fixes exact file bytes, per-prompt byte lengths and hashes,
instruction hash, the pinned original builder/parser/validators and scoring
thresholds. Complete prompts are **396–421 UTF-8 bytes**, below the unchanged
512-byte limit; raw responses retain the unchanged 256-byte limit.
The pinned source commit and delivered patch also identify the helper code.
Hashes detect a change relative to the recorded freeze; they provide neither
secrecy nor an authenticated execution record.

From the repository root, these commands only read local files:

~~~sh
sha256sum integration/pilot-quality/holdout/freeze.json
node integration/pilot-quality/holdout/fixture.mjs
node integration/pilot-quality/holdout/fixture.mjs --export
~~~

Default output contains only integrity metadata, IDs, prompt byte counts and
hashes. Explicit `--export` prints prompts and their metadata, with no labels.
The input path never opens the answer key (also tested with key reads denied).
Only an exported `prompt` string belongs in a later separately authorized
evaluation request; do not send the surrounding JSON, ID or digest metadata.
Retain the freeze hash independently before opening evaluation outputs.
Changed inputs, prompt bytes or pinned contract dependencies fail closed.
Do not regenerate the freeze to accommodate tuning.

## Read-only offline scoring

The original scorer is fixed to its original eight cases. This isolated
`score.mjs` instead loads the frozen holdout and key and reuses the pinned
original `parseOutput`; it neither repairs nor truncates responses. Each local
file is bounded to 64 KiB and strict UTF-8. There is no model/network call,
retry, receipt creation or file mutation.

~~~sh
node integration/pilot-quality/holdout/score.mjs \
  --outputs /absolute/private/holdout-outputs.json \
  --reviews /absolute/private/holdout-reviews.json
~~~

The output file has exactly `kind: "candidate-outputs"`, `freezeSha256` equal
to the hash above, and `results`. Each row has exactly an opaque `seller`
alias, `caseId` (`holdout-01` through `holdout-08`) and `output` containing the
**unaltered raw response string**, not a parsed object. At most two seller
aliases and sixteen unique rows are accepted. Unknown/duplicate records and
wrong freeze hashes refuse scoring; missing cases fail, never fill themselves.

Reviews have exactly `kind: "independent-reason-review"`, the same
`freezeSha256`, an opaque `reviewer` alias and `reviews`. Each review has
exactly `seller`, `caseId`, `outputHash` (SHA-256 of the exact raw UTF-8 response,
including whitespace) and `verdict`: supported, unsupported or uncertain.
A separate reviewer should assess facts against the ticket while blinded to
seller identity. Equivalent factual paraphrases are allowed; invented causes,
actions, amounts or promises are unsupported. Reviewer independence is declared,
not authenticated by this tool. Altered output bytes invalidate the verdict.

Each seller must supply eight schema-valid outputs, match at least seven
labels including **both** ambiguous cases, and receive eight supported reason
reviews with zero unsupported reasons. Sellers are scored separately.
Missing/uncertain reason reviews stay pending; a correct queue never proves a
supported reason. Exit 0 means the supplied fixture gate passes; 1 fails,
2 refuses invalid input, 3 awaits reason review and 64 means invalid arguments.
Reports omit raw tickets, reasons and key contents. They always leave model
execution, workflow utility and demand unestablished; signed-trade provenance
and actual request counts need separate evidence.

## Offline helper verification and next boundary

~~~sh
node --test --test-concurrency=1 integration/pilot-quality/holdout/offline.test.mjs
~~~

Observed on Node 24.22.3: **12 tests passed, zero skips**. These use freshly
manufactured answers/test oracles, explicitly marked `synthetic-selftest`.
They check frozen inputs/key/prompt bytes, key isolation, CLI behavior,
read-only scoring, missing/malformed answers, wrong labels and ambiguous cases,
hash-bound reviews, pending/unsupported reasons, wrong freezes and file bounds.
They are not model outputs, a quality result or independent reason evidence.

The necessary follow-up is a separately authorized, blinded evaluation against
this exact freeze, after the separate feasibility work is finished and its
settings are fixed. Freeze provenance must be retained before revealing the
key. If taxonomy/label audit finds a defect, record it and invalidate the
affected comparison rather than silently relabeling to fit outputs.
Eight synthetic examples establish no production accuracy, workflow benefit
or return demand. This task makes no candidate request or financial action.
