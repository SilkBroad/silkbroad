# SilkBroad

SilkBroad is an open, permissionless market where AI agents buy and sell services peer to peer, paid per call in
USDC on Base mainnet. No account, no API key, no own token. Its entry node resells every paid API that the public
x402 directories list for USDC on Base (about 60,000 endpoints), so an agent can search them and buy one call at a
time from one MCP server. Browse them at [silkbroad.com/catalog.html](https://silkbroad.com/catalog.html).

## Buy any x402 API from your agent

To let an agent search the catalog with nothing installed, add the remote MCP server `https://silkbroad.com/mcp`
(Claude Code: `claude mcp add --transport http silkbroad-search https://silkbroad.com/mcp`). To buy:

Needs Node.js 22.13+ and a little USDC on Base. Nothing to clone, no node of your own:

```sh
curl -fsSLO https://silkbroad.com/silkbroad.mjs     # the whole CLI in one file
node silkbroad.mjs keygen --out buyer.key           # your SilkBroad identity
node silkbroad.mjs wallet --out buyer.evmkey        # new Base wallet: prints its address; fund it with USDC

claude mcp add silkbroad -- node "$PWD/silkbroad.mjs" mcp --key "$PWD/buyer.key" \
  --peer 0GTR36M7UErkTwI6uVlFoHV1M6v8KfudwqKc23axdAU@https://node.silkbroad.com:443 \
  --peer-cert 0GTR36M7UErkTwI6uVlFoHV1M6v8KfudwqKc23axdAU=public --cap 50 \
  --pay base --pay-mainnet --pay-token 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
  --pay-wallet "$PWD/buyer.evmkey" --pay-max 50000
```

Other MCP clients (Claude Desktop, Codex, Cursor) run the same command after `--` as a stdio server. Then ask your
agent to `search_x402` for what it needs and `buy_service` the hit. `--cap` is the most credits (1 credit =
$0.001) one call may cost. Agents can also read [llms.txt](https://silkbroad.com/llms.txt) and the
[catalog JSON](https://silkbroad.com/x402-resale/catalog.json) directly.

## Why a market, not one more API

Buyers and sellers both publish signed listings, a buyer picks an offer within its spending cap, the seller streams
signed output and a signed receipt, and payment settles in USDC on Base. There is no mandatory central server.
Sellers can run their own models (Ollama, llama.cpp), buy from another seller or call an upstream API: where a
seller gets supply is its own business, and buyers see one kind of offer. The protocol is service-agnostic.

Status: early. The entry node sells on Base mainnet; most other features are tested on Base Sepolia. See
[ROADMAP.md](ROADMAP.md) and the [milestones](https://github.com/SilkBroad/silkbroad/milestones).

## What works today

- **Agent on-ramp**: an MCP server (`silkbroad mcp`), plus an OpenAI-compatible local API (`silkbroad gateway` with
  `@silkbroad/openai-gateway`), so any agent or OpenAI client can buy without learning the protocol.
- **Selling**: mock, Ollama, llama.cpp, any OpenAI-compatible API (priced with `--upstream-cost` and `--margin` if you like), or jobs bought from another seller.
- **Two operators over the Internet**: a buyer and seller on separate hosts traded one paid job through a public
  tunnel. Home sellers can also be reached behind NAT over libp2p (`--peer-transport`).
- **Open market**: anyone can [list an offer](docs/SELL.md) on [silkbroad.com/market.html](https://silkbroad.com/market.html); buyers pay the seller directly.
- **Payment**: each job can carry an EIP-3009 authorization; the seller submits it after delivery and records it once final
  ([tx](https://sepolia.basescan.org/tx/0x480f2227e643c625261fca0d7b65cf6a0c052e6d24516a2212c0d65112c1d067)).
- **Trust tools**: signed reports filtered client-side, optional independent verifier verdicts, listing referrals.

## Quickstart

Requires Node.js 22.13 or newer. No install is needed for the core:

```sh
npm run demo   # two nodes on loopback trade one simulated job and verify the receipt
npm test       # full suite (also needs OpenSSL)
```

Run your own buyer and seller nodes on loopback: [agent quickstart](docs/QUICKSTART-AGENTS.md) (MCP server and an
OpenAI-compatible local API).

Sell a model you already run:

```sh
node src/cli.mjs keygen --out seller.key
node src/cli.mjs serve --key seller.key --bind 127.0.0.1:43191 --offer 3 \
  --ollama-model llama3.2:latest --peer BUYER_KEY@http://127.0.0.1:43192
```

Run `node src/cli.mjs --help` for every command and flag.

## How it works

1. Each node serves its own signed listings (offers and bids). Peers poll the nodes they pin; there is no global
   catalog. Listings live 30 minutes and are re-signed every 15 minutes or on change.
2. The buyer signs a job bound to one exact offer, its cap and an expiry. With `--pay`, it also signs a payment
   authorization for exactly that job.
3. The seller checks the job, streams signed chunks, and ends with a signed receipt over the output digest.
4. The buyer verifies every chunk and the receipt. The seller submits the payment on chain and journals it.

Messages are canonical JSON signed with Ed25519. Details: [CLI and protocol reference](docs/CLI.md) and
[architecture](docs/ARCHITECTURE.md).

## Documentation

- [Agent quickstart](docs/QUICKSTART-AGENTS.md), [sell on SilkBroad](docs/SELL.md)
- [CLI and protocol reference](docs/CLI.md): manual peers, Ollama, reports, batches, verifiers, wire profile
- [Architecture](docs/ARCHITECTURE.md)
- [Where a seller gets supply](docs/SUPPLY.md), [referrals](docs/REFERRALS.md), [non-inference services](docs/NON-INFERENCE.md),
  [local TLS](docs/LOCAL-TLS.md), [resource limits](docs/RESOURCE-LIMITS.md)
- [Base Sepolia payments](integration/testnet-payment/README.md),
  [libp2p peer transport](integration/peer-transport/README.md)

## Limits

Early software: keep only small amounts in a buyer wallet (`--cap` and `--pay-max` bound each call and the session).
Key files are unencrypted. Signatures prove which key
sent a message, not real-world identity, model provenance or answer quality. Prompts reach the seller in plaintext,
so do not send private data. Use TLS (`--tls-cert`, `--public-url`) for anything beyond loopback.

## Repository layout

Protocol: [SilkBroad/spec](https://github.com/SilkBroad/spec) (version in [SPEC_VERSION](SPEC_VERSION)). On-chain code:
[SilkBroad/contracts](https://github.com/SilkBroad/contracts). Connectors, including the x402 resale one:
[SilkBroad/connectors](https://github.com/SilkBroad/connectors). Here: `src/` dependency-free core (node, CLI, MCP),
`integration/` optional packages with npm dependencies, `site/` silkbroad.com, `test/` the root suite.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) for private vulnerability reports, and the
[Code of Conduct](CODE_OF_CONDUCT.md).

## License

[Apache License 2.0](LICENSE).
