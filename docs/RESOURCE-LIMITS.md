# Resource limits

Every SilkBroad node protects itself from untrusted peers with plain size, count and rate limits. None of them needs
an account, stake, token or payment: a key is free to make, so every budget is per connection, per signer or total,
and one key or one peer can only ever fill its own share. Relaying other people's messages is never an obligation.

`test/resource-limits.test.mjs` checks that every row below matches the source, so this table stays true.

## Messages and jobs

| Limit | Value | Where |
| --- | --- | --- |
| `MAX_MESSAGE` signed envelope size | `8192` | src/protocol.mjs |
| `MAX_INPUT` job input (detached above 4 KB) | `1_048_576` | src/protocol.mjs |
| `MAX_JOB_BODY` HTTP job request body | `MAX_MESSAGE + MAX_INPUT + 64` | src/node.mjs |
| `MAX_QUOTED_JOB` quoted job request body | `5 * MAX_MESSAGE + 50` | src/node.mjs |
| `MAX_JOB_TTL` job lifetime, seconds | `30` | src/protocol.mjs |
| `MAX_JOB_SECONDS` longest stream, seconds | `600` | src/protocol.mjs |
| `MAX_LISTING_TTL` listing lifetime, seconds | `1800` | src/protocol.mjs |
| `MAX_CATALOG` catalog response read | `160 * 1024` | src/transport.mjs |
| `MAX_STREAM` job stream read | `96 * 1024` | src/transport.mjs |
| `MAX_REPORT_BODY` report relay body | `32 * 1024` | src/moderation.mjs |
| `MAX_REFERRAL_BODY` referral relay body | `32 * 1024` | src/referrals.mjs |
| `MAX_PEER_CARD_BYTES` peer card | `1024` | src/peer-card.mjs |

## Books (what a node stores for others)

| Limit | Value | Where |
| --- | --- | --- |
| `BOOK_LIMIT` gossiped listings, total | `20000` | integration/peer-transport/gossip.mjs |
| `LISTINGS_PER_SIGNER` listing slots per key | `64` | integration/peer-transport/gossip.mjs |
| `REPORT_BOOK_LIMIT` gossiped reports, total | `20000` | integration/peer-transport/gossip.mjs |
| `MAX_REPORTS` reports per reporter key | `64` | src/moderation.mjs |
| `TRUST_LIST_BOOK_LIMIT` trust lists, total (one per curator) | `20000` | integration/peer-transport/gossip.mjs |
| `MAX_REPORTS_PER_RELAY` reports taken per HTTP relay pull | `16` | src/moderation.mjs |
| `MAX_REFERRALS_PER_RELAY` referrals taken per relay pull | `8` | src/referrals.mjs |
| `MAX_LOCAL_REFERRALS` referrals kept | `32` | src/referrals.mjs |
| `MAX_PEERS` pinned HTTP peers | `16` | src/node.mjs |

Books evict expired entries first and refuse ('full') rather than evict a live entry of another signer.

## Connections and gossip rate

| Limit | Value | Where |
| --- | --- | --- |
| `OPEN_GOSSIP_CONNECTIONS` unpinned inbound peers with `--gossip-open` | `64` | integration/peer-transport/transport.mjs |
| `GOSSIP_BURST` new messages one peer may forward at once | `512` | integration/peer-transport/gossip.mjs |
| `GOSSIP_PER_SECOND` refill per peer | `32` | integration/peer-transport/gossip.mjs |
| `GOSSIP_BUDGET_PEERS` peers tracked by the budget | `4096` | integration/peer-transport/gossip.mjs |
| `SYNC_MAX_BYTES` one catalog/report/trust-list sync | `16 * 1024 * 1024` | integration/peer-transport/gossip.mjs |
| `MAX_FRAME` tunnel frame | `65536` | integration/peer-transport/tunnel.mjs |

Also enforced in integration/peer-transport (libp2p settings, not named constants): at most 16 connections without
`--gossip-open` (64 + 16 with it), 4 parallel dials, 3 s dial timeout, 2 inbound sync streams per protocol, 8 tunnels
per seller, relay hops 8 in / 8 out with 4 reservations of 60 s and 256 KiB each. GossipSub drops duplicates by the
SHA-256 of the message, caps inbound data at `MAX_MESSAGE + 1024`, and scores a peer -100 per invalid message, so it is
graylisted after one bad listing. Messages over a peer's budget are ignored before any signature check.
