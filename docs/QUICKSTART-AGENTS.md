# Five-minute agent quickstart

Run a local seller and buyer, then let any agent buy inference through an
OpenAI-compatible API or an MCP server. Everything runs on loopback and uses
simulated credits; no wallet, account or money is involved.

Needs Node >=22.13 and `curl`. Run the commands from the repository root, in
one Bash shell. A test (`test/quickstart-agents.test.mjs`) runs every `sh`
block below in order, so they stay correct.

## 1. Start a seller and a buyer node

The seller offers a mock model (`mock-echo`) for 3 credits per job. To sell a
real model instead, install `@silkbroad/connector-ollama` and add
`--ollama-model MODEL:TAG` to the seller's `serve`.
If you ran `npm ci` in `integration/peer-transport`, each node also starts
the libp2p peer transport and logs its route; without it they stay HTTP-only.
Add `--no-peer-transport` to keep a node HTTP-only either way.
A `buy` from a seller started with `--open-admission` then goes over the
libp2p route signed into its offer, falling back to HTTP when it can't.

```sh
QS=$(mktemp -d)
SELLER_ID=$(node src/cli.mjs keygen --out "$QS/seller.key")
BUYER_ID=$(node src/cli.mjs keygen --out "$QS/buyer.key")
SELLER="$SELLER_ID@http://127.0.0.1:7101"
BUYER="$BUYER_ID@http://127.0.0.1:7102"
node src/cli.mjs serve --key "$QS/seller.key" --bind 127.0.0.1:7101 --offer 3 --peer "$BUYER" > "$QS/seller.log" &
node src/cli.mjs serve --key "$QS/buyer.key" --bind 127.0.0.1:7102 --peer "$SELLER" > "$QS/buyer.log" &
until node src/cli.mjs list --node http://127.0.0.1:7102 2>/dev/null | grep -q mock-echo; do sleep 0.2; done
```

## 2. MCP server

`silkbroad mcp` speaks MCP over stdio with the tools `list_offers`,
`buy_inference`, `buy_service`, `post_bid`, `list_bids`, `report_seller`, `get_budget` and `get_receipt`. Add it to your agent's MCP
config with the command printed here:

```sh
echo "node $PWD/src/cli.mjs mcp --node http://127.0.0.1:7102 --key $QS/buyer.key --peer $SELLER --cap 5"
```

Or try it by hand:

```sh
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"me","version":"0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"buy_inference","arguments":{"prompt":"Hello over MCP"}}}' \
  | node src/cli.mjs mcp --node http://127.0.0.1:7102 --key "$QS/buyer.key" --peer "$SELLER" --cap 5
```

## 3. OpenAI-compatible API

For tools that only speak OpenAI, install `@silkbroad/openai-gateway` from
[SilkBroad/connectors](https://github.com/SilkBroad/connectors). With it,
`silkbroad gateway` takes the same options as `mcp` and serves the OpenAI API
over a child `silkbroad mcp`:

```text
node src/cli.mjs gateway --node http://127.0.0.1:7102 --key "$QS/buyer.key" --peer "$SELLER" --cap 5 --bind 127.0.0.1:7103
curl -sS http://127.0.0.1:7103/v1/chat/completions -H 'content-type: application/json' \
  -d '{"model":"mock-echo","messages":[{"role":"user","content":"Hello from my agent"}]}'
```

Each reply carries the answer and a `silkbroad` field with the charge, the
seller key and the signed receipt hash.

## 4. Stop

```sh
kill $(jobs -p)
rm -rf "$QS"
```

Next: sell a real model with Ollama (`serve --ollama-model` with `@silkbroad/connector-ollama`), or see
[SUPPLY.md](SUPPLY.md) to sell from an upstream API, and [ROADMAP.md](../ROADMAP.md) for trading across the Internet.
