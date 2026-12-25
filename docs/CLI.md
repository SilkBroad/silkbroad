# CLI and protocol reference

Detailed usage of the root `silkbroad` CLI (`node src/cli.mjs`) and the experimental wire profile. Start with the [README](../README.md).

## Run the peers manually

On a trusted machine, open a shell in the repo. Create two keys in a private
temporary directory. Public IDs are the values printed by `keygen`; private keys
can be deleted after stopping both nodes.

```sh
dir=$(mktemp -d)
SELLER=$(node src/cli.mjs keygen --out "$dir/seller.key")
BUYER=$(node src/cli.mjs keygen --out "$dir/buyer.key")
S="http://127.0.0.1:43191"
B="http://127.0.0.1:43192"

node src/cli.mjs serve --key "$dir/seller.key" --bind 127.0.0.1:43191 \
  --offer 3 --peer "$BUYER@$B" &
seller_pid=$!
node src/cli.mjs serve --key "$dir/buyer.key" --bind 127.0.0.1:43192 \
  --bid 'A custom summarizer with JSON output' --bid-max 5 --peer "$SELLER@$S" &
buyer_pid=$!
```

After both print `listening` and have had time to exchange listings (at most a
few seconds on a healthy machine):

```sh
node src/cli.mjs list --node "$B" # seller offer as seen by the buyer
node src/cli.mjs list --node "$S" # unfunded buyer bid as seen by the seller
node src/cli.mjs buy --node "$B" --key "$dir/buyer.key" \
  --peer "$SELLER@$S" --cap 4 --prompt 'Hello SilkBroad'

kill "$seller_pid" "$buyer_pid"
wait "$seller_pid" "$buyer_pid"
```

Without a node of your own, leave out `--node`: `list --peer ID@ORIGIN` and
`buy --peer ID@ORIGIN ...` read that seller's own signed `/v1/listings` instead of
your node's `/local/catalog` (`--review-with` still needs `--node`). This is how
the catalog at https://silkbroad.com buys from the entry node.

`buy` emits independently verified `chunk` envelopes as newline-delimited JSON
and a terminal `receipt` only after verifying the complete response. Treat prior
chunks as a partial result if the command exits unsuccessfully. At cap 2, no
offer matches. The buyer and seller do not route through a third process.

The real CPU-model smoke also verifies a signed
trade through a pinned local llama.cpp runner and model.

## Optional: an existing local Ollama

The mock stays the default. For a real attempt, use a trusted, already running
[cloud-disabled Ollama daemon](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features)
on the same machine with an already installed, text-capable model. Ollama must
support the explicit `:local` source selector. SilkBroad does not install,
pull, or configure anything. Check the daemon's cloud-disabled status separately;
a loopback socket alone does not prove where the daemon runs inference.

Instead of stopping both nodes after the manual example, replace just the
seller with an Ollama offer (substitute an explicit installed tag):

```sh
kill "$seller_pid"
wait "$seller_pid"
MODEL='llama3.2:latest'
node src/cli.mjs serve --key "$dir/seller.key" --bind 127.0.0.1:43191 \
  --offer 3 --peer "$BUYER@$B" --ollama-model "$MODEL" --ollama-port 11434 &
seller_pid=$!
```

`--ollama-model` needs `@silkbroad/connector-ollama` (SilkBroad/connectors)
installed where `serve` runs, and `serve --llama-model ALIAS --llama-port PORT`
needs `@silkbroad/connector-llama`; the node has no built-in model adapters.

The buyer node can stay up. From the same shell, after its catalog refreshes:

```sh
printf '%s' 'Write a short greeting.' | node src/cli.mjs buy \
  --node "$B" --key "$dir/buyer.key" --peer "$SELLER@$S" --cap 4 \
  --service inference/ollama-v1 --model "$MODEL" --prompt-stdin
```

A buyer can also publish an indicative demand for that model with
`--bid-service inference/ollama-v1 --bid-model "$MODEL"`. The buyer selects an
offer only if the exact service, model tag, declared adapter, pinned key and cap
match. This declares a model, not its digest, provenance, accuracy or availability.
The seller sends only to `127.0.0.1` at the configured port and the fixed
[`POST /api/generate`](https://docs.ollama.com/api/generate) path. It requests
the exact tag with Ollama's `:local` selector and does not accept URLs, redirects,
credentials or buyer-supplied generation options.

Prompts are at most 512 UTF-8 bytes and are neither published nor logged by
SilkBroad. Use stdin to keep them out of process arguments; seller and Ollama
still read plaintext. Model output, which can echo a prompt, goes to the buyer.
The connector requests a 2,048-token context and at most 128 generated tokens,
with a 20-second provider deadline and 4 KiB text output limit. It aborts on
disconnect and does not issue a receipt for empty, incomplete, or rejected
results. The signed wire shape is unchanged; its new service/model conventions
are experimental. Node tests use a deterministic fake Ollama behind a stand-in
connector (`support/fake-ollama-connector.mjs`); a live Ollama daemon was not tested here.

## Optional: local report policy

A client can opt into signed reports without changing anyone else's view.
Use synthetic test identities and claims when trying this locally:

```sh
node src/cli.mjs report --key "$dir/buyer.key" --subject-type peer \
  --subject="$SELLER" --reason abuse > "$dir/report.json"
node src/cli.mjs list --node "$B" --report "$dir/report.json" --trust-reporter="$BUYER"
```

A trusted report ranks the seller lower, it does not hide it: `list` and `buy`
order listings by a local score (each trusted reporter counts once, by its worst
report: -2 for `abuse`, `fraud` or `prohibited-service`, -1 otherwise), then by
price. Add `--hide-reported` to also hide listings at -2 or below. A report is
a claim, not proof. No signer is trusted by default; choose trusted keys
independently and rerun without the report or key to remove its effect. A
`listing` report targets one exact signed listing hash; a `peer` report applies to
that key's current and renewed listings, not to other identities. Signed reports
expire within seven days and contain one fixed reason (`abuse`, `fraud`,
`prohibited-service`, `spam`, `low-quality` or `overcharged`), no free text.
Only `overcharged` carries evidence: `report --key FILE --reason overcharged
--receipt receipt.json` embeds the disputed receipt (one saved `buy` receipt
line), which must be signed by the reported seller, and reports that seller's key.
It counts as mild (-1); buy a review of the job to back it up.

Reports can also travel between nodes. A node started with `--referrals` and
repeated `--share-report FILE` serves those reports to its neighbors, and every
`--referrals` node keeps the signed, unexpired reports its neighbors share
(at most 16 per neighbor in 32 KiB, 64 in total, deduplicated by hash; a node
passes on only its own reports, not relayed ones). Over libp2p gossip
(`serve --peer-transport --gossip-peer ...`), reports ride their own topic instead:
`--share-report` files are announced (again every 15 min), every peer checks and
forwards valid ones, and each node keeps up to 20,000 (64 per reporter key) for
`/local/reports`. Add `--node-reports` to
`list`, `buy`, `digest` or `buy-batch` to include them. The client asks only for
reports by the reporters it trusts (`/local/reports?reporter=KEY`, up to 32 keys
per request), so strangers' reports never crowd them out:

```sh
node src/cli.mjs list --node "$B" --node-reports --trust-reporter="$REPORTER"
```

Instead of choosing every reporter yourself, you can follow a curator. A curator
signs a trust list (up to 16 reporter keys, valid for at most 30 days), and a
client that names the curator with `--trust-curator` counts those reporters too.
A list signed by anyone else is ignored, and lists do not chain:

```sh
node src/cli.mjs trust-list --key "$dir/curator.key" --trust="$REPORTER" > "$dir/trust.json"
node src/cli.mjs list --node "$B" --node-reports --trust-list "$dir/trust.json" --trust-curator="$CURATOR"
```

Curators can also publish lists over libp2p gossip: `serve --peer-transport
--gossip-peer ... --share-trust-list FILE` announces the list (again every 15 min)
on its own topic, and every gossiping node keeps the newest live list per curator
(up to 20,000) at `/local/trust-lists`. A client adds `--node-trust-lists` to fetch
the lists of its `--trust-curator` keys from its node instead of passing files.

Relaying never means trusting: only `--trust-reporter` keys and the reporters on
a `--trust-curator`'s list count. There is no global ban list, enforcement, reporter election, or appeal
system. This policy does not revoke listings or end jobs already accepted.

A seller can fill jobs by buying from another seller or an upstream API; the
buyer sees an ordinary offer either way. See [where a seller gets supply](SUPPLY.md).

The [non-inference conformance demo](NON-INFERENCE.md) trades a UTF-8
SHA-256 result through the same signed protocol using a distinct request schema.

## Run a bounded buyer batch

With the local buyer and seller running, give the buyer one JSON array of
1–16 prompts through standard input:

```sh
printf '%s' '["first","second","third"]' | node src/cli.mjs buy-batch \
  --node "$B" --key "$dir/buyer.key" --peer "$SELLER@$S" --budget 7 --cap 4
```

The buyer checks all prompts before any trade, then places jobs serially.
Each authorization is capped by both the per-job limit and the remaining
batch budget. Output is NDJSON: indexed chunks and receipts plus one summary.
A missing or invalid receipt stops the batch, retains the entire uncertain
authorization in the summary, and exits nonzero. It does not retry. No eligible
offer or no remaining budget also stops the batch, with a distinct summary.
The budget is per process invocation, not a persistent wallet or a limit shared
across agents, and all amounts are simulated. No wire changes are needed.
When integration/peer-transport is installed, each job dials the libp2p route
the seller signs into its offer, like `buy`, and its receipt line carries
`route`; it buys over HTTP when the offer has no route or the route is
unreachable. `--no-peer-transport` keeps the batch HTTP-only.

## Optional: an independently signed verdict

The buyer can choose a separate reviewer after a trade (simulated or paid).
Run `buy --job-out "$dir/job.json"` to keep the signed job, save the terminal
`receipt` envelope as a canonical JSON line and save the exact concatenated
UTF-8 chunk text separately, with no appended newline. The reviewer refuses to
sign unless the job, the output and the seller key all match the receipt.

```sh
VERIFIER=$(node src/cli.mjs keygen --out "$dir/verifier.key")
node src/cli.mjs attest --key "$dir/verifier.key" --seller="$SELLER" \
  --receipt "$dir/receipt.json" --request "$dir/job.json" --output "$dir/output.txt" > "$dir/verdict.json"
node src/cli.mjs check-attestation --seller="$SELLER" --verifier="$VERIFIER" \
  --receipt "$dir/receipt.json" --attestation "$dir/verdict.json"
```

Use synthetic output locally; the verifier has access to the full result.
The built-in `json-object-v1` method checks whether the exact bytes decode as a
JSON object. Any other method id (for example `human-review/tone-v1`) is the
reviewer's own check: pass `--method ID --pass` or `--fail`, optionally
`--score 0-100` and `--evidence FILE` (only its SHA-256 is signed).
A checked `passes: false` is a valid signed opinion, not a command error.
The result is bound to the signed receipt and the explicitly pinned verifier
key. Different keys do not prove different operators, and even a passing
verdict does not prove factual accuracy or that the seller used a claimed model.
To let reviews rank sellers, pass the attestation files to `list`, `discover`,
`buy`, `digest` or `buy-batch` with repeated `--attestation FILE`. Only signers
you trust (`--trust-reporter`, or a subscribed curator's `--trust-list`) count:
each moves its seller +1 for a pass or -1 for a fail, once per reviewer, added
to the report score. A buyer can trade without using a verifier.

A review can also be bought as an ordinary job. A reviewer runs
`serve --review-service --offer PRICE` (service `review/attestation-v1`, demo
method `json-object-v1`). A buyer adds `--review-with KEY@URL --review-cap N`
to `buy`: after the job, it sends the signed job, output and receipt to that
pinned reviewer as a separate job, paid at the reviewer's price (with the same
`--pay` settings, if any), checks the returned attestation and prints the review
receipt and attestation last. `--attestation-out FILE` saves the attestation for
later `--attestation` use. With `--pay`, the reviewer runs its own `--pay-wallet`
and journal and settles its job like any seller. There is no reviewer discovery and
no effect on the seller's settlement. Connector buys (`--service SVC --input JSON`)
take `--job-out` and `--review-with` too, except that a sealed `--grant-out`
result cannot be reviewed.
`gateway` and `mcp` take the same `--review-with KEY@URL --review-cap N`: every
completion is then reviewed (simulated credits only) and the result is returned
under `silkbroad.review` (OpenAI API) or `review` (MCP `buy_inference`), with the
reviewer, price, `passes` and the signed attestation. A failed review is reported
there and never hides the verified completion.

## Protocol directions in this prototype

- **M0: direct discovery.** Each configured peer serves only its own signed listings
  over HTTP. A node polls its explicitly configured key + loopback endpoint
  pairs and locally validates author, origin, fixed fields, signature, and expiry.
  Nodes can offer, bid, or do both. Bids contain public custom requirements and an
  indicative maximum, not a payment authorization. Optional [listing referrals](REFERRALS.md) are leads only, not trusted peers.
  No global view or bid-to-quote flow. A seller can see a bid but cannot respond with a quote yet.
- **M1: one simulated job.** The buyer selects a verified fixed-price offer within
  its cap. The signed request binds the buyer, seller, exact signed offer, service
  version, input, cap, expiry and random request ID. The seller checks it, then sends
  signed ordered chunks and a terminal receipt tied to that request and the output
  digest. The replay cache rejects duplicates during the original request window
  within one running seller process. A retry after disconnect needs a new ID.
- **Simulation.** No balance, deposit, voucher, transfer or economically enforceable
  accounting exists. The seller reserves a local in-flight slot, refuses prices
  over the per-job cap and records one fake charge on local completion. An observed
  cancellation before local completion produces no receipt or charge; there is
  no acknowledgement, so the seller cannot tell whether a final receipt arrived.
  A restart forgets all simulation and replay state. This is not payment, refunds,
  arbitration, delivery atomicity or double-spend protection across sellers.

### Prototype wire profile

The version-1 envelope is JSON with exactly `version`, `kind`, `publicKey`,
`body`, and `signature`. The kinds are `listing`, `job`, `chunk`,
`receipt`, `report` and `attestation`. Public keys and signatures are unpadded base64url raw Ed25519 bytes
(32 and 64 bytes). Sign `SilkBroad protocol envelope v1\n` (including the LF)
followed by the canonical UTF-8 JSON of the envelope excluding `signature`.
References to listings and jobs are lowercase hex SHA-256 of their complete
canonical signed envelopes; the output digest hashes the concatenated UTF-8 chunks.

The JSON subset is compact (no insignificant whitespace), recursively sorts
object keys by JavaScript UTF-16 code-unit order, uses JavaScript JSON string
escapes for well-formed Unicode, and permits only safe integers for numbers.
This is an experimental profile, not a frozen interoperability standard. On
HTTP, listings and requests are canonical JSON; stream frames are one canonical
envelope per line followed by LF. The implementation rejects unknown
versions, non-canonical/duplicate JSON fields, invalid signatures, expired
records and oversized payloads. Limits include 180-second listings,
30-second requests, a 16-peer configuration cap and 4 concurrent jobs.

## Seller capacity

A seller runs up to 4 jobs at once by default and answers `429 busy` beyond that.
`serve --max-concurrent N` (1-1024) raises it for a bigger GPU or an upstream API.

`serve --capacity N` advertises the seller's capacity in its offer as
`details.capacity = { concurrent, available }` ([spec](https://github.com/SilkBroad/spec/blob/main/spec/listings.md#capacity)):
how many jobs it runs at once (`--max-concurrent`) and how many more units it will sell, counted in the offer's
unit (jobs for a fixed price, seconds, periods or `unit:NAME`). The seller never sells more than N units: a metered
job may use only what is left when it starts and ends there with a receipt, and once nothing is left new jobs get
`429 sold_out`. Unused units of a job go back to the pool, and a failed job uses none. The offer is re-signed when
capacity changes, at most every 10 seconds, so buyers see a fresh number; `buy`, `gateway` and `mcp` skip offers that
say `available: 0`, and MCP `list_offers` shows `capacity`. `--capacity unlimited` states only the concurrency.
The count lives in memory: a restart starts again from N.

Change capacity while the seller runs (loopback only), for example after adding a GPU or topping up an upstream account:

```sh
curl -s http://127.0.0.1:PORT/local/capacity                                  # {"advertised":true,"concurrent":4,"available":120,"running":1}
curl -s -X POST http://127.0.0.1:PORT/local/capacity -d '{"available":5000}'  # new stock; the offer is re-signed at once
curl -s -X POST http://127.0.0.1:PORT/local/capacity -d '{"concurrent":16,"available":null}'  # more at once, no stock limit
```

Jobs live 30 seconds by default. `serve --max-seconds N` (1-600) puts `maxSeconds`
in the offer, so buyers may sign jobs that live up to N seconds, for long streams.
Prompts are 512 bytes by default. `serve --max-prompt-bytes N` (up to 1 MB, mock
model or `--upstream-openai`) puts `maxPromptBytes` in the offer; `buy`, `gateway` and
`mcp` skip offers whose limit is below the prompt (the gateway answers
`context_length_exceeded`, MCP `list_offers` shows `max_prompt_bytes`), and `--upstream-cost` prices the larger worst case.
Replies are 4 KB by default. `serve --max-output-bytes N` (up to 64 KiB, same adapters)
puts `maxOutputBytes` in the offer; seller and buyer both refuse a longer reply, and with
`--upstream-openai` the upstream `max_tokens` grows to N/32 (priced by `--upstream-cost`).
`serve --per PER` meters the offer per `job`, `second` or `unit:NAME` instead of one fixed
price per job; see [METERING.md](METERING.md). With `--per second --step S` the seller
signs an interim `usage` frame (seconds used, charge so far) every S seconds of a session;
`buy --session --max-steps N` buys at most N such steps.
`serve --per period --period S` sells a subscription: `buy --subscribe --pass-out FILE` pays once
and saves a signed pass; `buy --pass FILE` then runs jobs without paying until the pass expires. `--pass-jobs N` caps the jobs one pass covers.
`buy --spend-journal FILE --daily-cap N --seller-daily-cap N` caps what this buyer commits per
UTC day, in total and per seller, in the same credits as `--cap`. Each job reserves its cap in
the local journal and settles to the receipt's charge; offers above what is left are skipped.
`gateway` and `mcp` take the same three flags; a request over the cap gets HTTP 429
`daily_cap_reached` from the gateway, or a tool error from MCP. Reviews bought with `--review-with` count against the same caps, per reviewer.
A disputed charge can be reported with `report --reason overcharged --receipt FILE`.
`serve --offer N --connector FILE [--connector-config FILE]` sells any service from a
connector module you write (or an installed package, `--connector @silkbroad/connector-word-count`); `--connector-cmd "CMD ARGS"` runs one in any language over JSON lines, and `--connector-url URL` calls one over HTTP. See [CONNECTORS.md](CONNECTORS.md).
Replay records are kept only until each job expires (at most 100,000 held), so
sustained throughput is bounded by concurrency and job speed, not by a record count.

## Problem reports and refunds

A buyer tells the seller a job went wrong with a signed claim ([spec claims.md](https://github.com/SilkBroad/spec/blob/main/spec/claims.md)).
Refunds are voluntary: the protocol holds no money. For a refund the buyer can enforce, pay into the review escrow.

```sh
# seller: take claims, store them in a directory, and sign a refund policy into the offer
silkbroad serve --key seller.pem --offer 3 --claims-dir claims --claims-window 604800 --refund-policy discretionary
# buyer: keep the job (--job-out) and the receipt (the last line buy prints), then claim
silkbroad claim --key buyer.pem --peer SELLER@URL --job job.json --receipt receipt.json \
  --problem wrong-output --note "asked for JSON" --refund 3000 --claim-out claim.json
silkbroad claim --peer SELLER@URL --claim claim.json      # asks again: pending, or the signed answer
# seller: list, then answer (send a refund on chain first and pass its hash)
silkbroad claims --dir claims
silkbroad claims --dir claims --key seller.pem --resolve JOB_ID --outcome refunded --refund 3000 --tx 0xHASH
# buyer: a claim left unanswered, or answered with no refund, can become a public report
silkbroad report --key buyer.pem --reason unresolved-claim --claim claim.json --resolution resolution.json
```

Problems are `not-delivered` (the only one without a receipt), `wrong-output`, `incomplete`, `overcharged` and
`other`; `--refund` is in token atoms and must be 0 on unpaid offers. `--refund-policy none` answers every claim at
once with no refund; `full` promises a full refund within the window. The `credited` answer (refund into prepaid
balance), the libp2p claim stream and MCP/gateway tools are not wired yet (#289).

## Peer transport by default

When `integration/peer-transport` is installed (`npm ci` there), `serve` starts
the libp2p peer transport by default and prints its `route`. With no libp2p
peers given it joins as an open gossip peer on loopback (as `--gossip-open`).
Without the package, `serve` stays HTTP-only. `--no-peer-transport` turns the
transport off; `--peer-transport` (or any libp2p flag such as
`--peer-transport-buyer`, `--gossip-peer`, `--gossip-open`) makes it required,
so a missing package is an error instead of a silent fallback.

A prompt or connector (`--service S --input JSON`) `buy` (no `--peer-route`) likewise dials the libp2p route a seller
signed into its open-admission offer (see below) when the package is
installed, and prints a `peer-route` line. It buys over HTTP instead when the
offer has no route, the route does not answer within 3 s (checked before any job
is sent), or with `--no-peer-transport`. `--subscribe` and `--pass` go over the route too: the pass
travels on the stream right after the job, and a refused or used-up pass ends the stream with no output. A `--session` buy goes over the route too and prints each signed step; the stream lives as long
as the offer's `maxSeconds` allows. A `--grant-out` buy goes over the route too; the
sealed grant is still saved, never printed. `--preflight` checks the chosen offer
against the seller's listings first; a stale or unreachable one falls back to
HTTP (with `--peer-route`, a stale offer fails before any job is sent). `--pay`
works over the route too: the payment goes on the stream right after the job.
`--spend-journal` daily caps apply on the route as on HTTP; an offer over what is
left today falls back to HTTP, which tries the other offers. `--job-out` saves
the signed job on either path, and `--review-with` reviews a job from either
path. The review goes over the libp2p route the reviewer signed into its offer
(logged as `review-route`), and over HTTP when it has none; the gateway and MCP
do the same and report it as the review's `route`.

## Open admission

By default a seller only takes jobs from its `--peer` keys (`403 unknown_buyer`
otherwise). `serve --offer N --open-admission` takes jobs from any key; a paid
offer (`--pay`) still runs nothing without a valid payment. An open seller limits
each buyer key to `--key-rate` jobs/s (default 10) and each client IP to
`--ip-rate` requests/s (default 200, listings included); more get `429 rate_limited`.
Quote-required mode still needs pinned buyers.

With the peer transport running, an open-admission offer also signs its libp2p
routes into the offer (`details.routes`) and takes libp2p jobs from any buyer, not
only pinned `--peer-transport-buyer` keys. By default the routes are the node's
loopback TCP (and `--peer-transport-ws`) addresses; repeated `--announce-route ADDR`
(up to 4, each ending in `/p2p/<own peer ID>`) signs others instead, such as
`/dns4/HOST/tcp/443/wss/p2p/ID` behind a TLS tunnel.

Gossip can be open too. `serve --peer-transport --gossip-open` lets any libp2p
peer dial in to gossip listings, reports and trust lists (up to 64 unpinned
connections), so one node can act as a hub that peers pin with
`--gossip-peer HUB_KEY@ROUTE`. It never lets an unpinned peer send a job over
libp2p (an open-admission offer does that), and invalid gossip still costs the sender its score. A node that joins
pulls each new peer's live listings once on connect, so it sees the market at
once instead of waiting for sellers to re-announce.

Relaying is optional. `--relay trusted` makes the node forward (and serve on sync
on join) only gossip signed by keys it trusts, `--relay own` only its own
messages; `--accept trusted` also stops it storing anything from unknown keys.
With `--referrals`, the HTTP referral and report relay follows the same policy.
Trusted keys are pinned peers (including `--peer`), `--trust-reporter KEY`, and keys on live trust lists
by `--trust-curator KEY` (gossiped) or on the node's own `--share-trust-list`.
Ignored messages cost the sender no score. Default: `--relay all --accept all`.

A hub can be a public entry point without a public IP. `--peer-transport-ws PORT`
adds a libp2p WebSocket listener on `127.0.0.1:PORT` (the output prints its
`wsRoute`). Put a TLS-terminating tunnel (for example Cloudflare Tunnel) in front
of that port, and peers pin the hub with
`--gossip-peer HUB_KEY@/dns4/HOST/tcp/443/wss/p2p/HUB_PEER_ID`. Routes accept
only loopback TCP/WebSocket or a DNS name on 443 over wss; Noise still
authenticates the hub's key end to end, so the tunnel cannot pose as the hub.

## Market directory

How sellers and buyers who do not know each other meet; the selling guide is [SELL.md](SELL.md).

- `serve --announce entry|URL` tells a directory this seller's `--public-url` (`POST /v1/market`), now and every 10
  minutes. `entry` means the public entry nodes in `src/entry-nodes.mjs`. `--description` and `--example` say what the
  offer sells. The node prints `listed` or `not-listed` with the reason.
- `serve --market-directory` runs a directory, and so does `--gossip-open`: it reads each announced origin's signed listings,
  serves the live offers on `GET /v1/market[?service=ID][&seller=KEY]`, re-reads every 5 minutes and drops a seller
  after two failed reads. It lists at most 1,000 origins and 16 offers per origin, and dials public addresses only.
  `--market-deny KEY|HOST` refuses a seller key, or a host with its subdomains.
- `list --market entry|URL [--query TEXT]` prints the offers. `buy --market entry|URL --seller=KEY` buys from one of
  them, and `mcp --market entry|URL` adds the `search_market` tool and the `seller` argument of `buy_service`. A market
  seller is only ever bought from by its key: service names are free text, and anyone can copy one at a lower price.

## Byte tunnels (proxy bandwidth)

A seller can sell metered byte tunnels to its pinned libp2p buyers:
`serve --peer-transport --peer-transport-buyer KEY --tunnel-allow HOST:PORT...
--tunnel-price N [--tunnel-per unit:byte|unit:kib|unit:mib]` publishes a
`net/tunnel-v1` offer (default `unit:kib`, `--max-seconds` bounds each tunnel)
and dials only the listed destinations. Instead of `--tunnel-allow`, any tunnel
connector (delivery `tunnel`, e.g. `--connector-cmd "CMD ARGS"`) decides which
destinations it takes and where to connect; see [CONNECTORS.md](CONNECTORS.md). The buyer runs
`silkbroad tunnel --node URL --key FILE --peer KEY@URL --peer-route ROUTE --cap N`,
which prints `tunnel-proxy` with a local HTTP CONNECT proxy address. Each
CONNECT is one tunnel job (at most `--cap` each); when it ends, a
`tunnel-receipt` line shows the bytes up/down, the signed usage and the charge,
checked against the buyer's own count. Charges are simulated unless the seller
adds `--pay ... --pay-journal FILE` (a tunnel-only seller needs no `--offer`) and the buyer adds
`--pay ... --pay-deposit ATOMS`: one test-token deposit then pays the tunnels' metered charges.

## Earnings

`silkbroad earnings --pay-journal FILE` reads a seller's payment journal
(read-only, no RPC) and prints one JSON row per chain, token and payee:
`realized` atoms in finalized transfers, `inFlight` atoms delivered or submitted
but not yet final, `inEscrow` atoms finalized into a review escrow (held by the
contract, which may refund the buyer, so not realized), `owedCredit` prepaid by buyers and not yet spent on jobs, and
`earned` = `realized` - `owedCredit`. Spend only from `earned`.
With `--pay-rpc URL` (needs npm ci in integration/testnet-payment) it also reads each
escrow on that RPC's chain: released ones move into `realized`, refunded ones leave
`inEscrow` and show only under `refunded`/`refundedTransfers`.

## Limits of the local prototype

Plain loopback HTTP deliberately provides **no transport confidentiality**.
The [optional pinned TLS 1.3 transport](LOCAL-TLS.md) is also loopback-only.
Do not expose either listener to the internet, send private data, or use an
untrusted shared machine. Signatures authenticate a key's messages, not real-world identity,
authorization beyond explicit peer configuration, model provenance, quality,
or that any result reached its buyer. Key files are unencrypted. Discovery and
catalogs are in memory. The root loopback demo does not cover Internet discovery, NAT traversal, paid
verification, shared reputation, real upstream providers, production settlement,
deployment, or funds. A production attempt needs secure
transport, abuse and resource policies, durable replay handling, and explicit
settlement/recovery decisions.

## OpenAI-compatible gateway

The OpenAI-compatible gateway is a connector package, `@silkbroad/openai-gateway` in
[SilkBroad/connectors](https://github.com/SilkBroad/connectors); the node has no built-in copy. With it installed
where the node runs, `gateway` takes every `mcp` option plus `--bind` and runs the package over a child
`silkbroad mcp`, so payments, passes, reviews, escrow, spend caps and trust options all work the same:

    silkbroad gateway --node http://127.0.0.1:PORT --key buyer.key --peer SELLER_KEY@http://127.0.0.1:PORT --cap 4 --bind 127.0.0.1:8080

Then point the client at `http://127.0.0.1:8080/v1` (any API key). The package README lists the endpoints and the
`silkbroad` response field. Without the package, `gateway` exits and says where to get it.

`mcp` follows the same rule: without `--pass` it neither lists nor buys subscription offers. With `mcp --pass FILE`, `list_offers` shows that pass's seller (`per: "period"`, `pass_expires_at`) and every `buy_inference` is a free job on the pass (`price: 0`); an expired or refused pass is a tool error starting `pass_expired:` or `pass_refused:`.

## MCP server for agents

Claude Code, Claude Desktop, Codex and other MCP clients can use the market directly (local simulated credits, no real money). Run your own buyer node first (`silkbroad serve --key buyer.key ...`), then register the stdio server. Claude Code:

    claude mcp add silkbroad -- node /path/to/silkbroad/src/cli.mjs mcp --node http://127.0.0.1:PORT --key /path/to/buyer.key --peer SELLER_KEY@http://127.0.0.1:PORT --cap 4

Claude Desktop (`claude_desktop_config.json`):

    {
      "mcpServers": {
        "silkbroad": {
          "command": "node",
          "args": ["/path/to/silkbroad/src/cli.mjs", "mcp", "--node", "http://127.0.0.1:PORT",
                   "--key", "/path/to/buyer.key", "--peer", "SELLER_KEY@http://127.0.0.1:PORT", "--cap", "4"]
        }
      }
    }

No node of your own: leave out `--node` and `mcp` reads each `--peer`'s own signed listings, like `buy`. `post_bid`, `list_bids` and `--review-with` still need `--node`. The copy-paste setup that buys real x402 calls from the entry node with Base mainnet USDC is on https://silkbroad.com/catalog.html and in https://silkbroad.com/llms.txt.

`search_x402` searches an x402 resale catalog (default https://silkbroad.com/x402-resale/catalog.json, or `--x402-catalog URL`; refreshed at most every 10 minutes): every word of `query` must match, with optional `max_price` and `limit` (1-50). Each result has `service`, `price` (credits), `usd`, `method`, `description` and `buy_service_input` (`{ resource, input }`): put the upstream request in `input` and pass it to `buy_service` with that `service`.

`buy_inference` and `buy_service` return the verified output, `price` (what the receipt charged), `listing_id` and `offer_price` (the offer the job was signed for, as `list_offers` names it), `receipt_hash`, `seller` and `settlement`.

When integration/peer-transport is installed (`npm ci` there), `buy_inference` dials the libp2p route a seller signs into its offer, like `buy`, and returns it as `route`; it buys over HTTP when the offer has no route or the route is unreachable. `--no-peer-transport` keeps it HTTP-only.

`buy_service` buys one job of any other service a pinned seller sells through a connector (for example `text/word-count-v1` or `http/api-v1`): pass `service`, the service's JSON `input` and an optional `max_price`. Find offers with `list_offers` and its `service` argument. It follows `buy_inference`'s rules (cheapest eligible offer within the cap, verified receipt, never retried, libp2p route first, reviews and escrow when configured), and its `receipt_hash` works with `get_receipt` and `report_seller`. Session and sealed side-delivery offers are left out; buy those with `silkbroad buy`.

`list_bids` shows the public bids your node sees, its own included (`mine: true`), highest `indicative_max` first, with an optional `model` filter. Bids come from any signer, not only pinned peers (`pinned` says which); their `requirements` are untrusted text, and a bid is a wish, not an order.

`get_budget` shows what the server may still spend: `cap`, `review_cap` (with `--review-with`), and `session.spent` and `session.purchases` for this MCP session. With `--spend-journal FILE --daily-cap N --seller-daily-cap N` it adds `daily`: the UTC `day`, both caps, `spent_today`, `room_today` and, per pinned seller, `spent_today` and `room_today`. A job's cap drops to the seller's room, so an agent can plan several purchases before it hits the daily cap.

`report_seller` signs a moderation report with the MCP `--key` about the seller of a purchase from this session (`receipt_hash` from `buy_inference`) and returns it as `report`. An `overcharged` report carries that receipt as evidence. Save `report` as a file to use it with `--report FILE` or `serve --share-report FILE`.

`mcp` takes the same `--report`, `--trust-reporter`, `--trust-curator`, `--trust-list`, `--attestation`, `--node-reports`, `--node-trust-lists` and `--hide-reported` options as `list` and `buy`. `list_offers` then shows each offer's `score` and orders by it before price, and neither `list_offers` nor `buy_inference` uses an offer `--hide-reported` hides.
