# Delivery modes

Every offer says how its result reaches the buyer (#103).

| Mode | Offer `details.delivery` | What the job returns | Then |
| --- | --- | --- | --- |
| on-protocol | absent (default) | the result itself, as signed chunks | nothing; the job is the service |
| side | `side` | an access grant sealed to the buyer | traffic goes directly between buyer and seller |

## Which data types flow where

| Data type | Mode | Why |
| --- | --- | --- |
| Inference replies, API responses, digests, reviews | on-protocol | small, per request, the receipt hashes the output |
| Streams (long completions, logs) | on-protocol | signed chunks, up to the offer's `maxSeconds` |
| Files up to the offer's `maxOutputBytes` (64 KiB max) | on-protocol | same as any output |
| Proxy bandwidth, byte tunnels | on-protocol | carried by the peer transport (#106) |
| Cluster access (kubeconfig), VMs, GPU boxes (SSH) | side | the buyer uses the resource directly |
| API keys, endpoint + token, database URLs | side | the buyer calls the upstream itself |
| eSIM QR / activation codes, licenses, vouchers | side | the code is the product |
| Large files and datasets | side | a signed download URL, fetched directly |

## How side delivery works

1. `buy --grant-out FILE` makes a one-time X25519 key pair and puts the public key in the job input as `grantKey`.
2. The seller's connector (declared with `delivery: 'side'`) never sees `grantKey`. It yields one JSON grant:
   `{ "kind": "...", "expiresAt": UNIX_SECONDS, ... }`, at most 2 KB.
3. The node seals the grant to `grantKey` (X25519, HKDF-SHA256, AES-256-GCM; Node crypto only, `src/grants.mjs`) and
   streams only the sealed box. Relays, logs and anyone holding the signed stream see ciphertext.
4. The receipt's `outputHash` covers the sealed box. The buyer checks it, opens the grant and writes it to `FILE`
   (mode 0600). The grant is never printed.

Buyers that do not ask for side delivery never take a side offer. A side offer's price is for issuing the grant;
usage after that is the seller's to meter and bill through receipts (pay-as-you-go sessions, #104).

Try it with the stub connector:

```
silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 5 --peer BUYER@URL \
  --connector examples/connectors/kubeconfig-grant.mjs
silkbroad buy --node URL --key buyer.key --peer SELLER@http://127.0.0.1:8401 --cap 5 \
  --service access/kubeconfig-v1 --input '{"namespace":"demo"}' --grant-out grant.json
```
