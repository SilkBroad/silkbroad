# Connectors

Everything a seller sells plugs into the SilkBroad core as a connector: a local model, a resold API,
a proxy, a cluster or something nobody has thought of yet. The core signs listings, jobs, chunks and
receipts; the connector only does the work. There is no registry and no allow-list.

## The contract

A connector module's default export is a connector object, or a function `(config) => connector`
(it may be async):

| Field | Meaning |
| --- | --- |
| `service` | Versioned service name, e.g. `text/word-count-v1` |
| `details` | Public JSON the offer carries (at most 1 KB; never secrets) |
| `delivery` | `on-protocol` (results go back as signed chunks, default) or `side` (one JSON access grant, sealed to the buyer; see [DELIVERY.md](DELIVERY.md)) |
| `validate(input)` | Throw if the buyer's input is not acceptable. Runs before any work |
| `run(input, { signal, meter, emit })` | Async generator of text pieces |

`signal` aborts when the buyer leaves, the job expires or the meter runs out. `meter` is set on
metered offers (`serve --per unit:NAME`, see [METERING.md](METERING.md)): call `meter.add(n)` before
yielding what you counted. `emit(event)` writes a `connector-event` log line; keep prompts, output
and keys out of it.

The node bounds the rest: input size (1 MB), piece size, total output (the offer's
`maxOutputBytes`, 4 KB by default), job lifetime and the buyer's cap. Built-in sellers (mock,
Ollama, llama.cpp, OpenAI-compatible upstream, digest, review) run behind the same contract.

## Example

[examples/connectors/word-count.mjs](../examples/connectors/word-count.mjs) is a full connector:

```js
export default function wordCount(config) {
  const maxText = config.maxText ?? 2048;
  const validate = input => {
    if (typeof input?.text !== 'string' || !input.text || Buffer.byteLength(input.text) > maxText) throw new Error('bad text');
  };
  return {
    service: 'text/word-count-v1',
    details: { maxText },
    validate,
    async *run(input, { signal, meter, emit }) {
      validate(input);
      signal.throwIfAborted();
      const words = input.text.split(/\s+/).filter(Boolean).length;
      if (meter?.per === 'unit:word') meter.add(words);
      emit({ event: 'counted', words });
      yield JSON.stringify({ words });
    },
  };
}
```

Sell it:

```text
silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 2 \
  --connector examples/connectors/word-count.mjs [--connector-config config.json]
```

More examples: [http-api.mjs](../examples/connectors/http-api.mjs) sells calls to any HTTP API per
request (`--per unit:request`; allowed methods and paths in the config, upstream credentials in a
separate `secretsFile`, a failed upstream call fails the job so nothing is charged),
[heartbeat.mjs](../examples/connectors/heartbeat.mjs) is a session, and
[kubeconfig-grant.mjs](../examples/connectors/kubeconfig-grant.mjs) uses side delivery.

Proxy bandwidth (`net/tunnel-v1`) runs through tunnel connectors (spec delivery `tunnel`): the
connector takes or refuses each destination and answers `connect` with the address to dial, while the
node keeps the stream, byte metering and receipt. Serve one with `--tunnel-price N` and any connector
flag (`--connector-cmd`, `--connector-url` or a package); no `--offer` is needed. `--tunnel-allow
HOST:PORT...` is the shorthand for the built-in allow-list proxy connector.

`--connector-config` passes a JSON object (at most 64 KiB) to the factory. Put credentials in a file
the connector reads itself, not in the config or the details. A connector is code you run with the
node's permissions: only load modules you trust.

## Installed packages

`--connector` also takes the name of an installed npm package, such as one from SilkBroad/connectors:

```text
npm install @silkbroad/connector-word-count
silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 1 --per unit:word \
  --connector @silkbroad/connector-word-count
```

The node looks the name up in `node_modules` from the current directory upwards. A package with one
`bin` runs as a JSON-lines child process (below); a package without one is loaded as a module.

## Any language: a child process

`serve --connector-cmd "CMD ARGS"` runs a connector written in any language. The node starts the
command (no shell; quotes group words) and speaks JSON lines with it over stdin and stdout, as
specified in SilkBroad/spec `spec/connectors.md`: `describe` once, then `validate`, `run` and `cancel`
per job, answered by `valid`, `piece`, `meter`, `event`, `done` or `error`. stderr is a free-form log.
A connector that answers `meter` lists the units it counts in its `describe`; `serve --per unit:NAME`
refuses to start when the connector does not count NAME. A broken message fails that job.

[examples/connectors/word_count.py](../examples/connectors/word_count.py) is the word counter in Python:

```text
silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 1 --per unit:word \
  --connector-cmd "python3 examples/connectors/word_count.py"
```

## Any language: over HTTP

`serve --connector-url URL` calls a connector served over HTTP, on the same machine or remote. The
messages are the same: `GET URL/describe` answers one `describe` message once at start, and each job is
one `POST URL/validate` or `POST URL/run` whose body is the message and whose answer is JSON lines
(`application/x-ndjson`, status 200). Cancelling a run closes its connection. Messages still carry the
job's `id`. The node checks every message just as for a child process, so a remote connector cannot
charge for a unit it did not declare or report usage on an unmetered offer.

The same Python example serves HTTP with `--http PORT`:

```text
python3 examples/connectors/word_count.py --http 8411 &
silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 1 --per unit:word \
  --connector-url http://127.0.0.1:8411
```

The URL carries no secrets the node knows about: put any auth for a remote connector behind the
connector itself (for example a local proxy), and use https for anything that leaves the machine.
