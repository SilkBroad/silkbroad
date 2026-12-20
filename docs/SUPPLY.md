# Where a seller gets supply

There is one seller role. A seller can run its own model, buy each job from
another SilkBroad seller, or call a third-party API. That choice is the seller's
business: the offer a buyer sees looks the same either way, and nobody upstream
has to approve it. The buyer gets the seller's price, the seller's signed output
and the seller's signed receipt. A listing is a seller's claim, so a buyer should
assume any seller may process a prompt anywhere and not put private data in it.

A seller that buys from someone else carries that risk itself: if the upstream
charges for a job and the buyer's leg then fails, there is no cross-leg refund.
Checking that an upstream provider's terms allow the use is also the seller's job.

## Selling from a third-party chat API

A seller can serve jobs from any API that speaks the OpenAI chat-completions format
(OpenRouter, Groq, Together, OpenAI, a self-hosted vLLM):

```text
silkbroad serve --key seller.key --bind 127.0.0.1:PORT --offer 3 --peer BUYER_KEY@URL \
  --upstream-openai https://openrouter.ai/api/v1 --upstream-model MODEL \
  --upstream-key-file upstream.key
```

- These flags run `@silkbroad/connector-openai-upstream` (SilkBroad/connectors), which
  must be installed where `serve` runs (`npm install @silkbroad/connector-openai-upstream`);
  the node has no built-in OpenAI adapter (#246). Usage logs as a `connector-event`.
- The offer is an ordinary `inference/prompt-v1` offer for `MODEL`: one prompt in,
  text out. Buyers select it with `--service inference/prompt-v1 --model MODEL`, and
  the MCP server and the OpenAI gateway package list the model like any other.
- The API key is read from a file, sent only in the Authorization header to the
  upstream, and never appears in listings, receipts or error messages. Upstream
  error bodies are not forwarded.
- Price: either a fixed `--offer`, or `--upstream-cost IN,OUT --margin PCT` in place of
  `--offer`. This is a private pricing helper for the seller; nothing about it is
  published. IN and OUT are the upstream's rates in atoms (1e-6 dollar) per million
  tokens, so "$0.10 in / $0.40 out per 1M" is `--upstream-cost 100000,400000`. A job
  has one fixed price, so the offer is the worst-case job (544 prompt tokens, 128 reply
  tokens) at upstream cost plus the margin, rounded up. After each job the seller prints
  an `upstream-usage` connector event with the real token counts, so the realized margin
  is visible. It never includes the prompt, the reply or the key.

## Selling jobs bought from another seller

A seller can fill each job by buying the same job from one pinned SilkBroad seller.
The source seller runs a plain offer and does not need to know who buys from it.
This local demo uses three separate identities and simulated credits:

```sh
node src/cli.mjs serve --key "$SOURCE_KEY" --bind "$SOURCE_BIND" \
  --offer 2 --peer "$SELLER_PEER"
node src/cli.mjs serve --key "$SELLER_KEY" --bind "$SELLER_BIND" \
  --offer 4 --peer "$BUYER_PEER" --source-from "$SOURCE_PEER" --source-cap 2
node src/cli.mjs serve --key "$BUYER_KEY" --bind "$BUYER_BIND" --peer "$SELLER_PEER"
printf '%s' 'Synthetic prompt only' | node src/cli.mjs buy \
  --key "$BUYER_KEY" --node "http://$BUYER_BIND" --peer "$SELLER_PEER" --cap 4 --prompt-stdin
```

- The seller's offer is an ordinary `inference/mock-v1` offer at its own price.
- For each job the seller fetches the source's current signed offer, requires it to
  be the same service within `--source-cap`, and sends nothing if the offer is
  unsigned, tampered with, over the cap or for another service.
- Only after verifying the source's complete signed receipt does the seller forward
  the output and sign its own receipt. There are two independent trades.
- With `integration/peer-transport` installed, each source job goes over the libp2p route
  the source signed into its offer (`serve --open-admission` signs one) and the seller
  prints a `source-route` line; HTTP is used when there is no route, it is unreachable,
  or with `--no-peer-transport`.
- This demo runs on loopback with the mock service only.

## Reselling an x402 endpoint

`silkbroad serve --offer CREDITS --resell-x402 URL --resell-service SERVICE --resell-wallet EVMKEY --resell-max ATOMS` sells any
x402 endpoint (scheme `exact` on Base or Base Sepolia) as a SilkBroad offer. Each job's JSON input is the upstream request body;
with `--resell-method GET` (for the many GET endpoints) it is a flat object of strings, numbers and booleans sent as query
parameters. The seller's wallet pays the upstream per call, never more than `--resell-max` atoms, and the offer must be priced at or above
that cap (1 credit = 1000 atoms). The upstream URL is not advertised. Check the upstream's terms before reselling it.

One seller can resell many endpoints beside its main offer: `--resell-catalog FILE.json --resell-wallet EVMKEY` signs one
more offer per entry of a JSON list `[{"service": "date/add-v1", "url": "https://...", "method": "GET", "max": 1000, "offer": 2}]`
(`max` in atoms, `offer` in credits, at least `max`). The main offer must be priced per job; with `--open-admission` it
needs `--pay`, so strangers pay before our wallet pays an upstream. All offers then settle first, as below.

To resell the whole x402 market without picking endpoints, run the x402 resale connector
(`@silkbroad/connector-x402-resale` in SilkBroad/connectors) beside the node. It builds its catalog from the public
x402 discovery lists, refreshes it on a timer and sells every entry through a ladder of per-job services
`x402/call-N-v1` (N = the upstream price in credits, rounded up, plus a margin). The node signs the ladder with
`--connector-offers URL|FILE.json`, a list `[{"url": "http://.../tier/N", "offer": N}]` of HTTP connectors (the
connector serves it at `/offers.json`), plus `--pay-settle-first` so every buyer payment settles before an upstream
is paid. Buyers find resource ids and prices in the connector's `/catalog.json`.

With `--pay` (which then needs `--pay-rpc`), the seller settles the buyer's payment on chain as soon as it checks it and
waits for the receipt, before it pays the upstream: resale needs no USDC of the seller's own, only gas. If the job then
fails, the buyer gets the same amount back from the seller's wallet. This mode takes one plain payment per job (no
`--pay-batch`, `--per` or `--escrow`).
