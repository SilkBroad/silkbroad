# Non-inference conformance service

This experimental endpoint hashes UTF-8 text using SHA-256. It exists to prove
that inference is the first market, not an assumption in the protocol. The
service advertises `text/sha256-v1` with an algorithm and encoding, not a model.
It accepts exactly `{"text":"…"}` (1–512 UTF-8 bytes) and responds with the
lowercase hex digest. It does not contact any upstream.

In the two-process [README demo](../README.md), add `--digest-service` to the
seller's `serve` command, and optionally add `--bid-service text/sha256-v1` to
the buyer's bid. Use the digest buyer subcommand instead of inference:

```sh
printf '%s' abc | node src/cli.mjs digest --node "$B" --key "$dir/buyer.key" \
  --peer "$SELLER@$S" --cap 4 --text-stdin
```

When integration/peer-transport is installed and the seller signs a libp2p
route into its offer (`serve --open-admission`), `digest` dials that route and
prints a `peer-route` line before the receipt, like `buy`. It buys over HTTP
when the offer has no route or the route is unreachable; `--no-peer-transport`
keeps it HTTP-only.

The fixed request version, signed listing, signed job, signed chunk, terminal
receipt, cap checks and optional trust pins are unchanged. The test verifies
the known digest for `abc` and rejects an inference-shaped payload, a payload
with extra fields, a mismatched service, and a below-price cap. No launch or
commercial demand for paid hashing is implied; this is a conformance fixture.
