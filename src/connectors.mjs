// SPDX-License-Identifier: Apache-2.0
// Connectors (#101): everything a seller sells plugs into the core through one contract, whether it
// runs a local model, resells an upstream API or serves something that is not inference at all.
//
//   { service, details, delivery, validate(input), run(input, { signal, meter, emit }) }
//
// `run` is an async generator of text pieces. The node bounds everything around it: input size
// (MAX_INPUT), piece size (MAX_CHUNK), total output (the offer's maxOutputBytes), job lifetime and
// the buyer's cap (through `meter`). A connector never sees keys, payments or other jobs.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sealedRun, sideInput } from './grants.mjs';
import { encode, insist, serviceID } from './protocol.mjs';

// How results reach the buyer (#103): on-protocol (signed chunks over the job stream) or side, where
// the job's output is an access grant sealed to the buyer and the traffic then flows outside SilkBroad.
// See docs/DELIVERY.md.
export const DELIVERY = Object.freeze(['on-protocol', 'side']);
const FIELDS = new Set(['service', 'details', 'delivery', 'validate', 'run']);
const MAX_DETAILS = 1024;
const MAX_EVENT = 2048;

// Checks a connector object and returns a frozen copy with defaults filled in.
export function checkConnector(c) {
  insist(c && typeof c === 'object' && !Array.isArray(c), 'connector must be an object');
  for (const name of Object.keys(c)) insist(FIELDS.has(name), 'unknown connector field: ' + name);
  serviceID(c.service);
  const details = c.details ?? {};
  insist(details && typeof details === 'object' && !Array.isArray(details), 'connector details must be an object');
  let size;
  try { size = encode(details).length; } catch { insist(false, 'connector details must be plain JSON'); }
  // The node adds its own details (limits, payment, nonce) next to these, inside the 2 KB listing limit.
  insist(size <= MAX_DETAILS, 'connector details over ' + MAX_DETAILS + ' bytes');
  insist(!Object.hasOwn(details, 'delivery'), 'connector details must not set delivery; use the delivery field');
  const delivery = c.delivery ?? 'on-protocol';
  insist(DELIVERY.includes(delivery), 'unsupported connector delivery: ' + delivery);
  insist(typeof c.validate === 'function', 'connector needs validate(input)');
  insist(typeof c.run === 'function', 'connector needs run(input, { signal, meter, emit })');
  return Object.freeze({ service: c.service, details: structuredClone(details), delivery, validate: c.validate, run: c.run });
}

// A built-in adapter ({ id, details, validate, stream(input, signal, meter) }) as a connector.
export function fromAdapter(adapter) {
  return checkConnector({
    service: adapter.id, details: adapter.details, delivery: 'on-protocol', validate: adapter.validate,
    run: (input, { signal, meter }) => adapter.stream(input, signal, meter),
  });
}

// The shape the node drives. `emit` receives a connector's own log events (never prompts or output).
export function toAdapter(connector, emit = () => {}) {
  const c = checkConnector(connector);
  const log = event => {
    try {
      const line = encode({ service: c.service, ...event });
      if (line.length <= MAX_EVENT) emit(JSON.parse(line.toString()));
    } catch { /* a connector's bad log line is dropped, never fatal */ }
  };
  if (c.delivery === 'side') {
    // The offer says so, the buyer's one-time key never reaches the connector, and only the sealed
    // grant leaves the node.
    return {
      id: c.service, details: { ...c.details, delivery: 'side' }, delivery: c.delivery,
      validate: input => c.validate(sideInput(input).rest),
      stream: (input, signal, meter) => sealedRun(c.run, input, { signal, meter, emit: log }),
    };
  }
  return {
    id: c.service, details: c.details, delivery: c.delivery, validate: input => c.validate(input),
    stream: (input, signal, meter) => c.run(input, { signal, meter, emit: log }),
  };
}

// Loads a third-party connector module: its default export is a connector, or a function
// (config) => connector (may be async). The seller chooses what runs; there is no registry.
export async function loadConnector(file, config) {
  insist(typeof file === 'string' && file.length > 0, 'expected a connector file');
  const module = await import(pathToFileURL(resolve(file)).href);
  const exported = module.default;
  insist(exported !== undefined, 'connector module needs a default export');
  return checkConnector(typeof exported === 'function' ? await exported(config ?? {}) : exported);
}

// `--connector NAME` takes an installed npm package as well as a file (#245), e.g. one from
// SilkBroad/connectors. A name is looked up in node_modules from `from` upwards, as Node does.
// A package with a `bin` speaks JSON lines (spec/connectors.md) and runs as a child process;
// otherwise its main module is loaded like a connector file.
const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
export const isConnectorPackage = spec => typeof spec === 'string' && PACKAGE_NAME.test(spec) &&
  !/\.[cm]?js$/.test(spec) && !existsSync(spec);

export function resolveConnectorPackage(name, from = process.cwd()) {
  insist(PACKAGE_NAME.test(name), 'not a package name: ' + name);
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    const root = join(dir, 'node_modules', name);
    if (existsSync(join(root, 'package.json'))) return packageEntry(name, root);
    if (dirname(dir) === dir) break;
  }
  insist(false, 'connector package not found: ' + name + ' (npm install it where serve runs)');
}

// Like resolveConnectorPackage, but undefined when the package is not installed.
export function findConnectorPackage(name, from = process.cwd()) {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    const root = join(dir, 'node_modules', name);
    if (existsSync(join(root, 'package.json'))) return packageEntry(name, root);
    if (dirname(dir) === dir) return undefined;
  }
}

function packageEntry(name, root) {
  let manifest;
  try { manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')); } catch { insist(false, 'bad package.json in ' + name); }
  const inside = file => {
    insist(typeof file === 'string' && file.length > 0, 'bad entry in ' + name + ' package.json');
    const full = resolve(root, file);
    insist(full.startsWith(root + '/') && existsSync(full), name + ' entry missing: ' + file);
    return full;
  };
  const { bin } = manifest;
  if (bin !== undefined) {
    const bins = typeof bin === 'string' ? [bin] : Object.values(bin ?? {});
    insist(bins.length === 1, name + ' must have exactly one bin to run as a connector');
    const file = inside(bins[0]);
    return { command: /\.[cm]?js$/.test(file) ? [process.execPath, file] : [file] };
  }
  let entry = manifest.exports;
  if (entry && typeof entry === 'object') entry = entry['.'] ?? entry;
  if (entry && typeof entry === 'object') entry = entry.import ?? entry.default;
  return { module: inside(entry ?? manifest.main ?? 'index.js') };
}
