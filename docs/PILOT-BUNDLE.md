# Private mock-pilot source bundle

This is a local source handoff, not a release or deployment. The builder reads
an explicit allowlist from one full 40-character Git commit ID. It never fetches,
publishes, uploads, executes package scripts or creates a tag.

## Build from the exact private checkout

This recipe is based on private draft
`d179a83cbaf1ef9206abc4126a64453d74a6795b`. It includes the current mandatory
`src/quote-acceptance.mjs` import, even for a default mock run.
Commit the bundle recipe/docs first. In that Git checkout:

```sh
REV=$(GIT_NO_REPLACE_OBJECTS=1 git rev-parse --verify HEAD)
env -i PATH="$PATH" node scripts/pilot-bundle.mjs \
  --revision "$REV" --out /absolute/private/new-pilot-source.tar
```

The output path must be new; the archive is created mode 0600. Save its printed
revision, byte count and archive SHA-256 privately. The command rejects symbolic
refs, short IDs, missing objects, missing allowlisted files, symlinks/gitlinks,
private-key PEM material, unsupported imports and a recipe that differs from the selected revision.
A source-only copy has no packaging provenance and **fails**. No revision is
inferred from a manifest, directory name, parent repository or development base.

## Exact minimal payload

The complete literal allowlist is `SOURCE_FILES` in
`scripts/pilot-bundle.mjs`:

- Sixteen CLI runtime modules: agent, buyer, cli, digest-service, inference,
  moderation, node, peer-source, protocol, quotes, referrals, services,
  simulation, transport, verification and quote-acceptance.
- `scripts/demo.mjs`, `support/local-demo.mjs`, and tracked `package.json`.
- This operator guide and `docs/LOCAL-TLS.md`.

The optional adapter modules are static CLI dependencies; their presence starts
no provider or engine. No weights or binaries accompany them. The demo source
contains its fixed synthetic fixture input; no captured/user prompt data,
outputs, keys, credentials, journals, network configuration, histories, logs,
Git metadata, dependencies, model/settlement assets or tests are bundled.
The packager itself is not needed by the recipient and is also excluded.
`package.json` retains source metadata; its test command is **not** a bundled
test suite or evidence of tests passing.

Two generated files accompany those 22 tracked files:

- `BUNDLE-MANIFEST.json`: selected commit/tree IDs, exact recipe identity,
  runtime requirement, and every payload file's Git blob, mode, size and SHA-256.
- `SHA256SUMS`: every payload file plus the manifest. It excludes itself to
  avoid a circular checksum. The archive's own SHA-256 is printed separately.

Files come from Git blobs, not the working tree, so dirty source edits and local
artifacts cannot enter the bundle. Every Git read sets
`GIT_NO_REPLACE_OBJECTS=1`; local replacements of commits, trees or blobs
cannot substitute different bytes under the named revision. Canonical uncompressed ustar uses sorted
names, fixed zero timestamps/UID/GID, empty owner names, regular files only and
tracked executable modes. No compressor/host/time metadata enters its bytes.

## Recipient: verify, extract privately, run the default

Compare the archive SHA-256 with the sender's value over an existing trusted
private channel. A checksum detects a byte mismatch; it is not a signature or
proof of source trust. No transfer is performed by the builder.

```sh
sha256sum /absolute/private/new-pilot-source.tar
umask 077
lab=$(mktemp -d)
tar -xf /absolute/private/new-pilot-source.tar -C "$lab"
(cd "$lab" && sha256sum -c SHA256SUMS &&
  env -i PATH="$PATH" node scripts/demo.mjs)
```

Exit 0 and the terminal 3-credit simulated receipt prove the extracted runtime
completed one independently keyed **local loopback mock trade**. They prove no
second-host reachability, real model, financial settlement or public readiness.
Keep the extracted directory private and remove it after the lab.

The recipient supplies separately:

1. Node >=22.13 (tested with 24.22.3), tar, SHA-256 tooling, OpenSSL, an SSH
   client and the hosts' existing socket-inspection tooling.
   No npm install is needed for the mock runtime.
2. Two already authorized private machines and an existing authenticated private
   link with loopback forwarding already permitted. The protocol still accepts only pinned
   `127.0.0.1:PORT` origins; a private IP alone is insufficient.
3. Fresh, local, disposable application identities and TLS material, plus
   independently confirmed public peer IDs/certificate pins. None are shipped.
4. Any optional full-suite, real-model or mock-chain tooling/source as a separate
   approved lab preparation. They are outside this two-machine mock bundle.

The self-contained manual runbook below uses only this payload and separately
supplied system tools/access. It does not require the full source checkout,
peer-card tools, optional harnesses or another unbundled guide.
No private endpoints, SSH configuration, credentials or routing policy are
guessed or provisioned. A separate k3s lab verified a cross-node mock trade
using its own private Pod path; the SSH-forward procedure below has not been
run across two machines. There is no release or real-wallet action.

## Standalone two-machine mock runbook

This procedure uses only the extracted bundle plus the separately supplied
system tools, private route/access and operators. It is an **unrun alternative
transport procedure**, not the procedure used for the verified k3s trade. Do not start it
until both hosts are authorized, the SSH host key is already trusted, both
forward directions are already permitted on loopback, and ports 43191/43192
are free on both hosts. No host-policy change or public relay is part of it.

Use S as seller and B as buyer. In the extracted bundle on each host, set
`ROLE=seller` on S or `ROLE=buyer` on B, then:

```sh
umask 077
pilot_keys=$(mktemp -d)
node src/cli.mjs keygen --out "$pilot_keys/$ROLE.key"
openssl req -x509 -newkey ed25519 -nodes -days 1 \
  -subj '/CN=SilkBroad private mock pilot' -addext 'subjectAltName=IP:127.0.0.1' \
  -keyout "$pilot_keys/$ROLE-transport.key" -out "$pilot_keys/$ROLE.pem"
openssl x509 -in "$pilot_keys/$ROLE.pem" -noout -fingerprint -sha256
```

Exchange **only** printed application public IDs and public PEMs over the
existing authenticated channel. Independently confirm each ID and certificate
fingerprint. Keep private keys local. Set `SELLER` and `BUYER` on both hosts
to those confirmed IDs. Save S's public PEM as `$pilot_keys/seller.pem` on B,
and B's as `$pilot_keys/buyer.pem` on S. Keep that host's variables available
in each foreground shell:

```sh
S=https://127.0.0.1:43191
B=https://127.0.0.1:43192
```

On B, set `SELLER_SSH` to the **existing approved private** SSH destination.
Keep this foreground channel open:

```sh
: "${SELLER_SSH:?Existing approved private destination required}"
ssh -N -T -o BatchMode=yes -o StrictHostKeyChecking=yes \
  -o ExitOnForwardFailure=yes \
  -L 127.0.0.1:43191:127.0.0.1:43191 \
  -R 127.0.0.1:43192:127.0.0.1:43192 "$SELLER_SSH"
```

Using each host's existing socket inspection, confirm the forward listeners
are actually on 127.0.0.1, then start each peer in another foreground shell.
Stop if bindings or routing exceed that scope; forward creation alone does
not prove destination reachability.

On S:

```sh
node src/cli.mjs serve --key "$pilot_keys/seller.key" --bind 127.0.0.1:43191 \
  --offer 3 --tls-cert "$pilot_keys/seller.pem" --tls-key "$pilot_keys/seller-transport.key" \
  --peer="$BUYER@$B" --peer-cert="$BUYER=$pilot_keys/buyer.pem"
```

On B:

```sh
node src/cli.mjs serve --key "$pilot_keys/buyer.key" --bind 127.0.0.1:43192 \
  --bid 'Synthetic private mock request' --bid-max 4 \
  --tls-cert "$pilot_keys/buyer.pem" --tls-key "$pilot_keys/buyer-transport.key" \
  --peer="$SELLER@$S" --peer-cert="$SELLER=$pilot_keys/seller.pem"
```

Require both listening records and all four peer/forward sockets to remain
loopback-only. Check discovery on B, then S:

```sh
node src/cli.mjs list --node "$B" --node-cert "$pilot_keys/buyer.pem"
# On S:
node src/cli.mjs list --node "$S" --node-cert "$pilot_keys/seller.pem"
```

The two views must contain the expected seller offer and buyer bid at those
exact signed origins. On B, make one fresh mock purchase:

```sh
printf '%s' 'Private lab synthetic greeting' | node src/cli.mjs buy \
  --node "$B" --node-cert "$pilot_keys/buyer.pem" --key "$pilot_keys/buyer.key" \
  --peer="$SELLER@$S" --peer-cert="$SELLER=$pilot_keys/seller.pem" \
  --cap 4 --prompt-stdin
```

Require exit 0, verified output `mock: Private lab synthetic greeting`, and a
verified terminal receipt charging three simulated credits. Next, make a
fresh purchase with only the seller PEM pin changed to B's `buyer.pem`:
require certificate rejection, nonzero exit and no verified receipt. Restore
the correct pin. With no job in flight, stop the SSH channel and make a new
purchase: require nonzero exit and no verified receipt. A cached listing is
not a live-link proof. Never retry an uncertain submitted job blindly.

Stop both peer processes and the channel, remove the disposable key
directories, and retain only private redacted status/hash/receipt-match
evidence. Passing proves this explicit private forwarded mock path, not
Internet discovery, independent human control, model execution, payment or
production readiness.

## Focused validation

```sh
node --test test/pilot-bundle.test.mjs
```

The test builds twice into isolated outputs, checks byte-identical hashes and
the full checksum manifest, rejects missing provenance/unsafe source/recipe
mismatch, proves tracked and untracked private artifacts stay excluded,
checks commit/tree/blob replacement resistance, and
runs the default dry run from an extraction. These tests are performed in the
source checkout and are not included in the recipient bundle.
