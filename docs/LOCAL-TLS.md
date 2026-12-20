# Pinned encrypted loopback transport

The default remains plain loopback HTTP for the disposable demo. For an
encrypted test each peer can independently make a short-lived certificate and
share just its public PEM with the other participant over a trusted channel.
Use an empty private directory and **test keys only**:

```sh
umask 077
openssl req -x509 -newkey ed25519 -nodes -days 1 -subj '/CN=SilkBroad local test' \
  -addext 'subjectAltName=IP:127.0.0.1' -keyout transport.key -out transport.pem
```

Each peer keeps its existing, separate SilkBroad signing key. On both sides set
the peer's origin to `https://127.0.0.1:PORT` and add these options to the
normal `serve` command:

```sh
--tls-cert YOUR_PUBLIC.pem --tls-key YOUR_TRANSPORT.key \
--peer "$REMOTE_KEY@$REMOTE_HTTPS_ORIGIN" --peer-cert="$REMOTE_KEY=REMOTE_PUBLIC.pem"
```

With an HTTPS catalog, `list`, `buy` and `buy-batch` need
`--node-cert CATALOG_PUBLIC.pem`. When buying, also pin each HTTPS seller
with `--peer-cert="$SELLER_KEY=SELLER_PUBLIC.pem"`. Do not pass a pin for an
HTTP origin. TLS-only listeners never fall back to HTTP.

Clients require TLS 1.3, verify the certificate against the configured PEM,
check its IP subject identity, and compare the actual leaf fingerprint. System
trust, redirects and TLS session resumption are not used for these requests.
The independent application key still signs the listing, jobs, chunks and
receipts: trusting a TLS certificate does not let its holder forge a different
SilkBroad key. Buyers authenticate to sellers at the signed-job layer; mutual
TLS is not required, and the listing endpoint is not private to specific
buyers. Pin rotation and secure initial exchange are manual in this lab.

The test suite requires OpenSSL for generating temporary certificates. The
runtime uses built-in Node APIs. This pass does not establish decentralized
discovery, NAT traversal, network availability, Internet-scale abuse
resistance, real-world participant identity, or encryption at rest. There is
still no reason to expose these listeners beyond loopback.
