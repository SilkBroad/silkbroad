// SPDX-License-Identifier: Apache-2.0
// Connectors in any language (#243), speaking the JSON-lines connector protocol of SilkBroad/spec spec/connectors.md:
// `serve --connector-cmd "CMD ARGS"` runs a child process over stdin/stdout, `serve --connector-url URL` calls an
// HTTP endpoint (local or remote). Either way the result is an ordinary connector object, so the node bounds it
// like any other: caps, output limits, lifetime.
import { spawn } from 'node:child_process';
import { outputLimit } from './limits.mjs';
import { insist, serviceID } from './protocol.mjs';

const MAX_LINE = 2 * 1024 * 1024;
const DESCRIBE_MS = 10_000;
const VALIDATE_MS = 30_000;
const CODES = new Set(['bad_input', 'failed']);
const UNIT = /^unit:[a-z][a-z0-9-]{0,31}$/;

// Splits a command line into argv: whitespace separates words, single or double quotes group them. No shell runs.
export function splitCommand(line) {
  insist(typeof line === 'string', 'expected a connector command');
  const words = [];
  let word = null, quote = null;
  for (const ch of line) {
    if (quote) { if (ch === quote) quote = null; else word += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; word ??= ''; continue; }
    if (/\s/.test(ch)) { if (word !== null) words.push(word); word = null; continue; }
    word = (word ?? '') + ch;
  }
  insist(!quote, 'unclosed quote in connector command');
  if (word !== null) words.push(word);
  insist(words.length > 0, 'empty connector command');
  return words;
}

// The unit a connector counts for an offer: named units, except unit:byte which the node counts itself.
export function connectorMeter(meter) {
  return meter && UNIT.test(meter.per) && meter.per !== 'unit:byte' ? { per: meter.per } : null;
}

// Checks a `describe` answer and returns the units the connector counts.
function described(description) {
  insist(description && typeof description === 'object' && description.type === 'describe', 'connector must answer describe');
  serviceID(description.service);
  insist(description.delivery === undefined || description.delivery === 'side' || description.delivery === 'tunnel',
    'connector delivery must be "side", "tunnel" or absent');
  const meters = description.meters ?? [];
  insist(Array.isArray(meters) && meters.every(unit => typeof unit === 'string' && UNIT.test(unit)), 'connector meters must be unit:NAME strings');
  return meters;
}

const failure = message => {
  insist(CODES.has(message.code) && typeof message.message === 'string', 'malformed connector error');
  return new Error('connector ' + message.code + ': ' + message.message);
};

// A "host:port" TCP address a tunnel connector names in `connect` (#244). IPv6 literals are not taken.
const ADDRESS = /^([A-Za-z0-9.-]{1,253}|\d{1,3}(?:\.\d{1,3}){3}):([1-9]\d{0,4})$/;
export function checkTunnelAddress(address) {
  const match = typeof address === 'string' && ADDRESS.exec(address);
  insist(match && Number(match[2]) <= 65535, 'tunnel connector must connect to "host:port"');
  return address;
}

// Tunnel delivery (spec/connectors.md "Tunnel delivery"): validate and run take {destination}; a run is answered
// with exactly one `connect` (the address the node dials) or `error`. The node keeps the bytes, meter and receipt.
function tunnelConnectorFrom(description, start) {
  return {
    service: description.service, details: description.details ?? {}, delivery: 'tunnel',
    async validate(input) {
      const job = start({ type: 'validate', input });
      try {
        const answer = await job.read();
        if (answer.type === 'error') throw failure(answer);
        insist(answer.type === 'valid', 'connector answered validate with ' + answer.type);
      } finally { job.end(false); }
    },
    async connect(input, { signal, maxOutputBytes = 0 } = {}) {
      const job = start({ type: 'run', input, meter: null, limits: { maxOutputBytes } }, signal);
      let answer;
      try {
        answer = await Promise.race([job.read(), new Promise((_, reject) => {
          if (signal?.aborted) reject(signal.reason);
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })]);
      } catch (error) { job.end(true); throw error; }
      job.end(false);
      if (answer.type === 'error') throw failure(answer);
      insist(answer.type === 'connect', 'tunnel connector answered run with ' + answer.type);
      return checkTunnelAddress(answer.address);
    },
  };
}

// The connector object for either transport. start(message) opens one job, sends `message` with its id and
// returns { read(): next message, end(cancel) }; end(true) tells the connector to stop.
function connectorFrom(description, start) {
  if (description.delivery === 'tunnel') return tunnelConnectorFrom(description, start);
  const connector = {
    service: description.service,
    details: description.details ?? {},
    ...(description.delivery ? { delivery: description.delivery } : {}),
    async validate(input) {
      const job = start({ type: 'validate', input });
      try {
        const answer = await job.read();
        if (answer.type === 'error') throw failure(answer);
        insist(answer.type === 'valid', 'connector answered validate with ' + answer.type);
      } finally { job.end(false); }
    },
    async *run(input, { signal, meter, emit } = {}) {
      const per = connectorMeter(meter);
      const job = start({ type: 'run', input, meter: per, limits: { maxOutputBytes: outputLimit(connector.details) } }, signal);
      let ended = false;
      const cancel = () => { if (!ended) { ended = true; job.end(true); } };
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        for (;;) {
          const message = await Promise.race([job.read(), new Promise((_, reject) => {
            if (signal?.aborted) reject(signal.reason);
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          })]);
          if (message.type === 'piece') {
            insist(typeof message.text === 'string', 'connector piece needs text');
            yield message.text;
          } else if (message.type === 'meter') {
            insist(per && Number.isSafeInteger(message.quantity) && message.quantity > 0, 'connector meter not allowed here');
            meter.add(message.quantity);
          } else if (message.type === 'event') {
            if (message.event && typeof message.event === 'object') emit?.(message.event);
          } else if (message.type === 'done') { ended = true; job.end(false); return; }
          else if (message.type === 'error') { ended = true; job.end(false); throw failure(message); }
          else throw new Error('connector sent an unknown message type');
        }
      } finally {
        signal?.removeEventListener('abort', cancel);
        cancel();
      }
    },
  };
  return connector;
}

const parse = line => {
  let message;
  try { message = JSON.parse(line); } catch { throw new Error('connector sent a line that is not JSON'); }
  insist(message && typeof message === 'object' && !Array.isArray(message), 'connector message must be an object');
  return message;
};

// Starts the command, asks it to describe itself and returns { connector, meters, close }.
export async function spawnConnector(command, { stderr = 'inherit' } = {}) {
  const [file, ...args] = Array.isArray(command) ? command : splitCommand(command);
  const child = spawn(file, args, { stdio: ['pipe', 'pipe', stderr] });
  const jobs = new Map(); // id -> (message | Error) => void
  let describing, dead = null, next = 0, buffer = '';

  const fail = error => {
    if (dead) return;
    dead = error;
    for (const deliver of jobs.values()) deliver(error);
    jobs.clear();
    describing?.reject(error);
  };
  const send = message => {
    insist(!dead, 'connector stopped');
    child.stdin.write(JSON.stringify(message) + '\n');
  };
  const receive = line => {
    const message = parse(line);
    if (message.type === 'describe' && describing) { const d = describing; describing = undefined; return d.resolve(message); }
    const deliver = jobs.get(message.id);
    insist(deliver, 'connector message for no open job');
    deliver(message);
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', data => {
    buffer += data;
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (line.trim() === '') continue;
      try { receive(line); } catch (error) { fail(error); child.kill(); return; }
    }
    if (Buffer.byteLength(buffer) > MAX_LINE) { fail(new Error('connector line over 2 MiB')); child.kill(); }
  });
  child.stdin.on('error', error => fail(error));
  child.on('error', error => fail(error));
  child.on('exit', code => fail(new Error('connector exited with code ' + code)));

  const description = await new Promise((resolve, reject) => {
    describing = { resolve, reject };
    const timer = setTimeout(() => reject(new Error('connector did not describe itself in time')), DESCRIBE_MS);
    timer.unref();
    try { send({ type: 'describe' }); } catch (error) { reject(error); }
  }).catch(error => { child.kill(); throw error; });
  let meters;
  try { meters = described(description); } catch (error) { fail(error); child.kill(); throw error; }

  // One connector process serves many jobs at once: messages are routed by id.
  const start = message => {
    insist(!dead, 'connector stopped');
    const id = 'j' + (++next).toString(36);
    const queue = [];
    let wake = null;
    jobs.set(id, m => { queue.push(m); wake?.(); wake = null; });
    send({ ...message, id });
    return {
      async read() {
        while (queue.length === 0) await new Promise(resolve => { wake = resolve; });
        const m = queue.shift();
        if (m instanceof Error) throw m;
        return m;
      },
      end(cancel) {
        if (cancel && jobs.has(id) && !dead) { try { send({ type: 'cancel', id }); } catch { /* stopped */ } }
        jobs.delete(id);
      },
    };
  };
  return {
    connector: connectorFrom(description, start), meters,
    close() { fail(new Error('connector closed')); child.stdin.end(); child.kill(); },
  };
}

// The base URL of an HTTP connector: http or https, no query or fragment. Paths are joined below it.
export function connectorURL(url) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('connector URL must be an absolute http(s) URL'); }
  insist(parsed.protocol === 'http:' || parsed.protocol === 'https:', 'connector URL must be an absolute http(s) URL');
  insist(!parsed.search && !parsed.hash, 'connector URL takes no query or fragment');
  return parsed.href.replace(/\/+$/, '');
}

// Reads JSON lines from a fetch response body, one message per call; null at the end.
function lineReader(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return async () => {
    for (;;) {
      const at = buffer.indexOf('\n');
      if (at >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (line.trim() === '') continue;
        return parse(line);
      }
      if (Buffer.byteLength(buffer) > MAX_LINE) throw new Error('connector line over 2 MiB');
      const { done, value } = await reader.read();
      if (done) {
        const rest = buffer + decoder.decode();
        buffer = '';
        return rest.trim() === '' ? null : parse(rest);
      }
      buffer += decoder.decode(value, { stream: true });
    }
  };
}

// Calls an HTTP connector: GET /describe once, then one POST /validate or /run per job answered with JSON lines.
// Cancelling a run closes its connection. Returns { connector, meters, close } like spawnConnector.
export async function connectConnector(url, { fetch: fetchImpl = globalThis.fetch } = {}) {
  const base = connectorURL(url);
  const open = new Set();
  let closed = false, next = 0;
  const call = async (path, init) => {
    const response = await fetchImpl(base + path, init);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error('connector ' + path + ' answered HTTP ' + response.status);
    }
    return response;
  };
  const response = await call('/describe', { signal: AbortSignal.timeout(DESCRIBE_MS) })
    .catch(error => { throw new Error('connector did not describe itself: ' + error.message); });
  const text = await response.text();
  insist(Buffer.byteLength(text) <= MAX_LINE, 'connector line over 2 MiB');
  const description = parse(text.trim());
  const meters = described(description);

  // Each request is one job; the id is still sent and must come back.
  const start = (message, signal) => {
    insist(!closed, 'connector closed');
    const id = 'j' + (++next).toString(36);
    const controller = new AbortController();
    const signals = [controller.signal];
    if (message.type === 'validate') signals.push(AbortSignal.timeout(VALIDATE_MS));
    else if (signal) signals.push(signal);
    open.add(controller);
    const reading = call('/' + message.type, {
      method: 'POST', signal: AbortSignal.any(signals),
      headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
      body: JSON.stringify({ ...message, id }),
    }).then(lineReader);
    reading.catch(() => {});
    return {
      async read() {
        const m = await (await reading)();
        insist(m !== null, 'connector closed the job without done');
        insist(m.id === id, 'connector message for no open job');
        return m;
      },
      end() { controller.abort(); open.delete(controller); },
    };
  };
  return {
    connector: connectorFrom(description, start), meters,
    close() { closed = true; for (const controller of open) controller.abort(); open.clear(); },
  };
}
