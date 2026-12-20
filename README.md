# SilkBroad

SilkBroad is a permissionless, two-sided marketplace for AI inference, built for agents. Buyers and sellers both
publish signed listings, a buyer picks an offer within its spending cap, the seller streams signed output and a
signed receipt, and payment settles in a stablecoin-style token on Base. There is no SilkBroad account, no own
token, no staking and no mandatory central server. Sellers can run their own models (Ollama, llama.cpp), buy from
another seller or call an upstream API: where a seller gets supply is its own business, and buyers see one kind of offer. The protocol is service-agnostic, so other digital services can use it later.

Status: working prototype on test networks only. See [ROADMAP.md](ROADMAP.md) and the
[milestones](https://github.com/SilkBroad/silkbroad/milestones).

## What works today

- **Agent on-ramp**: an MCP server (`silkbroad mcp`), plus an OpenAI-compatible local API (`silkbroad gateway` with
  `@silkbroad/openai-gateway`), so any agent or OpenAI client can buy without learning the protocol.
- **Selling**: mock, Ollama, llama.cpp, any OpenAI-compatible API (priced with `--upstream-cost` and `--margin` if you like), or jobs bought from another seller.
- **Two operators over the Internet**: a buyer and seller on separate hosts traded one paid job through a public
  tunnel. Home sellers can also be reached behind NAT over libp2p (`--peer-transport`).
- **Payment**: each job can carry an EIP-3009 authorization in the SilkBroad test token on Base Sepolia; the seller
  submits it after delivery and records it once finalized
  ([tx](https://sepolia.basescan.org/tx/0x480f2227e643c625261fca0d7b65cf6a0c052e6d24516a2212c0d65112c1d067)).
- **Trust tools**: signed reports filtered client-side, optional independent verifier verdicts, listing referrals.

## Quickstart

Requires Node.js 22.13 or newer. No install is needed for the core:

```sh
npm run demo   # two nodes on loopback trade one simulated job and verify the receipt
npm test       # full suite (also needs OpenSSL)
```

Agents: follow the [five-minute agent quickstart](docs/QUICKSTART-AGENTS.md) to start a seller and a buyer node,
then point an OpenAI client at `http://127.0.0.1:8080/v1` or register the MCP server:

```sh
claude mcp add silkbroad -- node /path/to/silkbroad/src/cli.mjs mcp \
  --node http://127.0.0.1:PORT --key /path/to/buyer.key --peer SELLER_KEY@http://127.0.0.1:PORT --cap 4
```

MCP tools: `list_offers`, `buy_inference`, `buy_service`, `post_bid`, `list_bids`, `report_seller`, `get_budget`, `get_receipt`.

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

- [Agent quickstart](docs/QUICKSTART-AGENTS.md)
- [CLI and protocol reference](docs/CLI.md): manual peers, Ollama, reports, batches, verifiers, wire profile
- [Architecture](docs/ARCHITECTURE.md)
- [Where a seller gets supply](docs/SUPPLY.md), [referrals](docs/REFERRALS.md), [non-inference services](docs/NON-INFERENCE.md),
  [local TLS](docs/LOCAL-TLS.md), [resource limits](docs/RESOURCE-LIMITS.md)
- [Base Sepolia payments](integration/testnet-payment/README.md),
  [libp2p peer transport](integration/peer-transport/README.md)

## Limits

Test networks and test tokens only; do not use real funds. Key files are unencrypted. Signatures prove which key
sent a message, not real-world identity, model provenance or answer quality. Prompts reach the seller in plaintext,
so do not send private data. Use TLS (`--tls-cert`, `--public-url`) for anything beyond loopback.

## Repository layout

The protocol is specified in [SilkBroad/spec](https://github.com/SilkBroad/spec) (this node implements the
version in [SPEC_VERSION](SPEC_VERSION)); on-chain code is in [SilkBroad/contracts](https://github.com/SilkBroad/contracts).
This repository is the reference node, CLI and connectors.

- `src/`: dependency-free core (protocol, node, CLI, MCP, connector host)
- `integration/`: optional packages with npm dependencies (payments, libp2p transport, SDK checks)
- `test/`: root test suite (`npm test`); `test/spec-vectors/` holds the spec's test vectors

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) for private vulnerability reports, and the
[Code of Conduct](CODE_OF_CONDUCT.md).

## License

[Apache License 2.0](LICENSE).
