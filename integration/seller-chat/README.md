# Private seller chat adapter

A small opt-in integration with the existing `src/node.mjs`, `src/protocol.mjs` and `src/transport.mjs`. It does not copy core modules, change the production CLI, provide a buyer adapter, download assets or supervise a two-seller lab. `adapter.mjs` supplies the service adapter; `seller.mjs` verifies operator-supplied cached assets and starts one seller with one owned daemon. Operators compose separate processes for multiple sellers.

## Contract

Service: `inference/chat-v1`. The unchanged job input is:

```json
{"model":"qwen2.5-1.5b-instruct-q4_0","messages":[{"role":"user","content":"Reply briefly."}],"maxTokens":24}
```

Exactly `model`, `messages` and `maxTokens` are accepted. Each message has exactly string `role`/`content`. An optional system message is allowed first, then user/assistant messages alternate and finish with user. Bounds: 1–8 messages, 3,000 UTF-8 bytes per content, 4,500 content bytes total, 5,000 framed bytes, 6,500 encoded input bytes and 1–128 output tokens. NUL/control bytes, literal model control markers `<|`, tools, images, extra fields and unknown model IDs are refused. ChatML is the only supported template; no application-specific prompt or grammar is added.

The output is one canonical JSON OpenAI-style `chat.completion` object, with one assistant message, `stop`/`length` finish reason and measured integer token usage. Empty native text is allowed. Native generation is non-streaming; the existing protocol still delivers signed chunks followed by a signed receipt. Buyers concatenate and verify those bytes, then parse the result. **Use a 25-second buyer delivery timeout:** the generic core `requestJob` default is five seconds for this service ID. No buyer/core timeout behavior is changed here.

Listings advertise exact model ID, revision and weight digest, quantization, template, limits and one active job per adapter. The owned-daemon setup adds the verified runtime manifest digest/build and truthfully declares `sharedDaemon:false`. The low-level factory defaults to `sharedDaemon:true` because it cannot prove daemon ownership; its capacity lock is per adapter instance, not global across adapters or sellers. Busy, cancelled, malformed or failed native requests receive no terminal receipt and are never retried or forwarded. Signed delivery does not attest model identity independently of the operator's controlled setup, prove answer quality or move funds.

## Operator-supplied cached assets

`startChatSeller(options)` requires:

```js
{
  runtime: {
    directory: '/absolute/operator/cache/runtime',
    binary: 'llama-server',               // relative to directory
    manifestPath: '/absolute/operator/runtime-pins.json',
    manifestSha256: '<64 lowercase hex>',
    build: 'b12994/c3e91d61a'
  },
  model: {
    id: 'qwen2.5-1.5b-instruct-q4_0',
    revision: '91cad51170dc346986eccefdc2dd33a9da36ead9',
    weightsPath: '/absolute/operator/cache/model.gguf',
    weightsSha256: 'dcd819ff094852c38faba6873d8ff0c9d51eadb2844539e52042ae5d647bbfdb',
    quantization: 'Q4_0', template: 'chatml'
  },
  buyerPeer: { id: '<buyer public key>', origin: 'http://127.0.0.1:PORT' },
  simulatedPrice: 3,
  lifetimeMs: 180000
}
```

These are examples of operator paths, not supplied cache locations or a download instruction. The manifest is a JSON map of every runtime file and symlink:

```json
{"llama-server":{"type":"file","sha256":"<64 lowercase hex>"},"libexample.so":{"type":"symlink","target":"libexample.so.0"},"libexample.so.0":{"type":"file","sha256":"<64 lowercase hex>"}}
```

Store the manifest outside the runtime directory so it does not need to hash itself. Use a manifest prepared from already authenticated/verified runtime artifacts. The manifest's exact bytes must match `manifestSha256`; all runtime bytes, links and the exact file set are then checked. Paths may not traverse outside the runtime directory, the executable must be a pinned regular executable file, and links must resolve to files inside that directory. Limits are 256 runtime files/links, 512 directory entries, eight nested directory levels, 256 MiB per runtime file, 1 GiB total runtime data, 1 MiB manifest and 2 GiB weights. Weights must be a regular file. Pin checks establish byte identity, not publisher authenticity, licensing or safety of an untrusted executable. Keep caches immutable and trusted while running; this is not protection against an actor modifying the host after verification. System libraries/OS are outside the vendor runtime manifest.

## Reusable setup

For the default HTTP profile, supply the options above in a private JSON file containing public peer/configuration data only:

```sh
node --input-type=module - /absolute/operator/options.json <<'JS'
import { readFile } from 'node:fs/promises';
import { startChatSeller } from './integration/seller-chat/seller.mjs';
const options = JSON.parse(await readFile(process.argv[2], 'utf8'));
const seller = await startChatSeller(options);
process.once('SIGTERM', () => { void seller.stop('signal'); });
process.once('SIGINT', () => { void seller.stop('signal'); });
console.log(JSON.stringify({ id: seller.id, origin: seller.origin, expiresAt: seller.expiresAt }));
const cleanup = await seller.closed;
if (!cleanup.sellerStopped) process.exitCode = 1;
JS
```

The setup generates an ephemeral Ed25519 seller key in memory by default. Programmatic callers may supply `key` as an existing Ed25519 private KeyObject; this module never reads or writes key files. Call `stop()` for idempotent owned-process cleanup and await `closed`. A finite lifetime is mandatory: 1–600 seconds, default 180 seconds after readiness. Startup health polling is bounded to 30 seconds (operator may lower `startupTimeoutMs`). An optional `listen` must remain literal `127.0.0.1:PORT`, with zero permitted for a fresh port. The default profile is HTTP loopback with no certificate pins. The optional TLS profile below requires an HTTPS buyer origin and its explicit public certificate pin. Both profiles reject non-loopback origins and listeners; neither establishes cross-host security.

The single daemon uses CPU only, two threads, context 8192, one slot, batch/microbatch 128, offline, no UI, no warmup and no context shifting. Native requests have a 20-second bound; signed core jobs retain their 30-second TTL. Seed 42, temperature 0 and prompt cache disabled are fixed. The native child receives a cleared environment with local executable/library paths; inherited proxies, provider credentials and Node preloads are not forwarded. Optional `onEvent` reports timestamps, hashes, usage and failure type without raw prompts/output or private keys. Observer failures are ignored. The library does not install global signal handlers; its caller owns process-level shutdown. SIGKILL/host failure can bypass cleanup.

## Opt-in existing pinned TLS transport

Supply `tls: {cert, key}` as PEM strings or Buffers and set `buyerPeer` to `{id, origin: 'https://127.0.0.1:PORT', certificate: buyerPublicCertificate}`. These are caller-supplied in-memory bytes, not key filenames. The helper neither provisions transport identities nor writes TLS material. It snapshots input buffers before asynchronous asset verification. The protocol's Ed25519 signing identity remains separate and in memory as before.

The TLS profile requires both the local certificate/key and a pinned HTTPS buyer peer. Missing pins, certificate fields on the HTTP profile and mixed HTTP/HTTPS profiles refuse before runtime/model startup. Only `cert` and `key` are accepted in `tls`; TLS version, SNI callbacks, permissive verification or other server options cannot be injected. Each PEM is bounded to 64 KiB. Certificates must be a single public leaf certificate, currently valid, with an IP SAN for `127.0.0.1`; the local private key must match the local certificate. A public pin containing an appended private key or certificate bundle is refused. Callers must authenticate the supplied pins independently; a well-formed certificate is not proof that it belongs to the intended peer.

Pass already staged files to the caller, without embedding private keys in an options JSON file:

```sh
node --input-type=module - OPTIONS.json SELLER-CERT.pem SELLER-KEY.pem BUYER-PIN.pem <<'JS'
import { readFile } from 'node:fs/promises';
import { startChatSeller } from './integration/seller-chat/seller.mjs';
const [config, cert, key, pin] = process.argv.slice(2);
const options = JSON.parse(await readFile(config, 'utf8'));
const seller = await startChatSeller({ ...options,
  tls: { cert: await readFile(cert), key: await readFile(key) },
  buyerPeer: { ...options.buyerPeer, certificate: await readFile(pin) } });
process.once('SIGTERM', () => { void seller.stop('signal'); });
process.once('SIGINT', () => { void seller.stop('signal'); });
console.log(JSON.stringify({ id: seller.id, origin: seller.origin,
  tlsCertificateSha256: seller.tlsCertificateSha256, expiresAt: seller.expiresAt }));
await seller.closed;
JS
```

Core `startNode` directly serves TLS 1.3 and signs its actual `https://127.0.0.1:PORT` listing origin. There is no proxy, alternate server, origin rewriting, service/job schema change, plaintext fallback or automatic pin rotation. `tlsCertificateSha256` is the public leaf's DER SHA-256, returned only for TLS mode. Buyer calls use the existing core `certificate` option, including listings and the 25-second job `exchange`; it is a pinned leaf with normal loopback subject validation, not a trust-on-first-use value learned from an advertisement. Restart/reconfigure explicitly for an authenticated new pin.

The configured buyer pin is forwarded to the existing core discovery client. A valid-looking but incorrect buyer pin may allow local startup, because startup does not require the buyer endpoint to be reachable; discovery against that pin fails closed and no unverified bid enters the catalog. This is not mutual TLS: incoming buyer identity is still checked by signed job authorization. Native model RPC remains HTTP on its separately owned loopback port. Failed, cancelled, replayed, exhausted/capped or otherwise unconfirmed jobs retain the existing no-retry/no-fallback/no-receipt rules; TLS does not authorize redispatch.

## Offline verification and boundary

```sh
node --test --test-concurrency=1 integration/seller-chat/offline.test.mjs
```

Tests use synthetic files and local fake native HTTP daemons, including one signed delivery through existing core helpers. They cover bounds, capacity, cancellation/no retry, exact cached pins, path/link escape, environment isolation, invalid requests, finite lifetime and failed startup cleanup. TLS tests use locally generated short-lived certificates in private temporary directories and existing core nodes; no runtime key or certificate fixture is committed. They exercise signed TLS 1.3 delivery, correct signed origin, pin/key/SAN/profile/validity refusal, failed discovery with a wrong buyer pin, TLS 1.2/plaintext downgrade, replay/cap checks and an unconfirmed cancelled job. They execute no real model, install/download nothing and contact no non-loopback endpoint. No new real-inference evidence is claimed by this port; the earlier private two-seller lab proof remains separate. This integration targets the existing Linux CPU llama.cpp `/completion` response contract and requires Node >=22.13. Parent-owned integration and any later real-model verification remain separate.
