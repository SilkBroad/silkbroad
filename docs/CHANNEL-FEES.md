# Channel fees

The SilkBroad protocol has no fee, and no channel charges one today. This page describes how a **sales channel** (a
catalog, a gateway, an agent shop, anyone who brings buyers) could take a share of the sales it brings, without
holding anyone's money. The code works on test networks only; mainnet refuses it.

## How it works

An offer already names the address it is paid to (`payTo`). For sales through a channel, the seller advertises a
payment split there instead of its own wallet: a contract that belongs to nobody and pays, say, 97% to the seller and
3% to the channel. The buyer signs the same EIP-3009 authorization as always. No protocol change, no new payment
scheme, and any x402 client pays it like any other address.

```sh
silkbroad x402  ... --channel CHANNEL_ADDR --channel-bps 300      # sells through the channel, payTo = the split
silkbroad serve ... --channel CHANNEL_ADDR --channel-bps 300      # same for a node's offers
silkbroad channel-split --seller A --channel B --channel-bps 300  # prints the split address, offline
silkbroad channel-split --seller A --channel B --channel-bps 300 --pay base-sepolia --pay-token T --pay-wallet KEY \
  --pay-rpc URL [--min-atoms N]                                   # pays out what the split holds; anyone may run it
```

The contracts are the existing [0xSplits v2.2](https://github.com/0xSplits/splits-contracts-monorepo) PullSplit, created
without an owner, so nobody can change the shares afterwards. The address follows from seller, channel and share alone.
The channel checks a seller by computing it and comparing it with the advertised `payTo`; the seller checks the
channel the same way.

## Properties

- **No custody.** Neither side can take the other's share, and neither is needed for a payout.
- **Neither side can block the other.** Shares are credited in the 0xSplits warehouse and withdrawn separately, so a
  recipient that cannot receive the token does not stop the other one.
- **Works for tiny payments.** Buyers pay the split one call at a time; the split is paid out rarely, whenever the sum
  is worth the gas. Measured on Base Sepolia: 378,458 gas for the first payout (it creates the split) and 135,368 for
  a later one, against about 63,000 for a single payment.
- **Only sales through the channel.** A seller's own offers keep its own wallet as `payTo`.
- **A share is at most 10%** (`--channel-bps` 1-1000).

## Limits

- A node or `x402` process has one `payTo`, so a seller runs a separate one for each channel.
- Nothing stops a buyer and a seller from dealing directly next time. A channel earns its share by being worth it.
- Refunds come out of the seller's own wallet, in full; the channel's share is not taken back.
- Settle all delivered payments before removing or changing `--channel`: the settler submits only payments to the
  seller wallet and to the current split.
- Not combined with review escrows, or with resales, which must pay their upstream from the buyer's money.
- `silkbroad earnings` counts what buyers paid, before the split.
- The token needs `approve` and `transferFrom`, as USDC has.
