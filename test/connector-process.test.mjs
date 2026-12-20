// SPDX-License-Identifier: Apache-2.0
// Connectors in any language (#243): JSON lines over a child process's stdin/stdout or over HTTP (SilkBroad/spec spec/connectors.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { connectConnector, connectorMeter, connectorURL, spawnConnector, splitCommand } from '../src/connector-process.mjs';
import { Meter } from '../src/metering.mjs';
import { publicID } from '../src/protocol.mjs';
import { getJSON, LISTINGS } from '../src/transport.mjs';
import { cli, eventually, ports, start, stopNodes } from '../support/local-demo.mjs';

const python = fileURLToPath(new URL('../examples/connectors/word_count.py', import.meta.url));
const command = 'python3 "' + python + '"';
// A tiny connector in Python that misbehaves on request, to check the node's side of the rules.
const script = (body, setup = '') => 'python3 -c "' + `
import json, sys
${setup}
def send(m): sys.stdout.write(json.dumps(m) + '\\n'); sys.stdout.flush()
for line in sys.stdin:
    m = json.loads(line)
${body}
`.replaceAll('"', '\\"') + '"';

const collect = async (connector, input, options) => {
  const pieces = [];
  for await (const piece of connector.run(input, options)) pieces.push(piece);
  return pieces;
};

test('command lines split without a shell', () => {
  assert.deepEqual(splitCommand(`python3 "my dir/c.py" --x 'a b'`), ['python3', 'my dir/c.py', '--x', 'a b']);
  assert.throws(() => splitCommand('   '), /empty/);
  assert.throws(() => splitCommand('a "b'), /quote/);
  assert.deepEqual(connectorMeter({ per: 'unit:word' }), { per: 'unit:word' });
  assert.equal(connectorMeter({ per: 'unit:byte' }), null);
  assert.equal(connectorMeter({ per: 'second' }), null);
  assert.equal(connectorMeter(undefined), null);
});

test('a Python connector describes itself, validates and runs a metered job', async t => {
  const { connector, meters, close } = await spawnConnector(command);
  t.after(close);
  assert.equal(connector.service, 'text/word-count-v1');
  assert.deepEqual(connector.details, { maxText: 2048 });
  assert.deepEqual(meters, ['unit:word']);
  await connector.validate({ text: 'hi there' });
  await assert.rejects(connector.validate({ nope: 1 }), /bad_input/);
  const meter = new Meter({ per: 'unit:word', price: 1, cap: 10 });
  const events = [];
  const [one, two] = await Promise.all([
    collect(connector, { text: 'one two three' }, { signal: AbortSignal.timeout(5000), meter, emit: e => events.push(e) }),
    collect(connector, { text: 'solo' }, { signal: AbortSignal.timeout(5000) }),
  ]);
  assert.deepEqual([one, two], [['{"words":3}'], ['{"words":1}']]);
  assert.equal(meter.quantity, 3);
  assert.deepEqual(events[0], { event: 'counted', words: 3 });
});

test('protocol faults fail the job, and a buyer leaving sends cancel', async t => {
  const { connector, close } = await spawnConnector(script(`
    if m['type'] == 'describe': send({'type': 'describe', 'service': 'test/faulty-v1'})
    elif m['type'] == 'run' and m['input'] == 'meter': send({'type': 'meter', 'id': m['id'], 'quantity': 1})
    elif m['type'] == 'run' and m['input'] == 'weird': send({'type': 'shout', 'id': m['id']})
    elif m['type'] == 'run' and m['input'] == 'slow': send({'type': 'piece', 'id': m['id'], 'text': 'tick'})
    elif m['type'] == 'run' and m['input'] == 'fail': send({'type': 'error', 'id': m['id'], 'code': 'failed', 'message': 'boom'})
    elif m['type'] == 'run' and m['input'] == 'cancels':
        send({'type': 'piece', 'id': m['id'], 'text': str(cancelled)}); send({'type': 'done', 'id': m['id']})
    elif m['type'] == 'cancel': cancelled += 1
`, 'cancelled = 0'));
  t.after(close);
  // A meter on an unmetered run breaks the rules.
  await assert.rejects(collect(connector, 'meter', { signal: AbortSignal.timeout(5000) }), /meter not allowed/);
  await assert.rejects(collect(connector, 'fail', { signal: AbortSignal.timeout(5000) }), /connector failed: boom/);
  const stop = new AbortController();
  const pieces = [];
  await assert.rejects((async () => { for await (const p of connector.run('slow', { signal: stop.signal })) { pieces.push(p); stop.abort(); } })());
  assert.deepEqual(pieces, ['tick']);
  // Two cancels: the faulty metered job and the job the buyer left; a job that sent `error` gets none.
  assert.deepEqual(await collect(connector, 'cancels', { signal: AbortSignal.timeout(5000) }), ['2']);
  // An unknown message type is a connector fault.
  await assert.rejects(collect(connector, 'weird', { signal: AbortSignal.timeout(5000) }), /unknown message type|connector/);
});

test('a connector that never describes itself or exits is refused', async () => {
  await assert.rejects(spawnConnector('python3 -c "import sys; sys.exit(3)"'), /exited with code 3/);
  await assert.rejects(spawnConnector(script(`    send({'type': 'describe', 'service': 'Bad Name'})`)), /versioned service|service/);
});

test('serve --connector-cmd sells a job metered per word from the Python connector', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-connector-cmd-'));
  const children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const buyer = generateKeyPairSync('ed25519').privateKey;
  const sellerKey = join(dir, 'seller.key');
  const [sellerID, [addr]] = await Promise.all([cli('keygen', '--out', sellerKey), ports(1)]);
  const origin = 'http://' + addr;
  await start(children, '--bind', addr, '--key', sellerKey, '--offer', '2', '--per', 'unit:word',
    '--peer', publicID(buyer) + '@http://127.0.0.1:9', '--connector-cmd', command);
  const [offer] = await getJSON(origin, LISTINGS);
  assert.equal(offer.body.service, 'text/word-count-v1');
  assert.equal(offer.body.terms.per, 'unit:word');
  const result = await requestJob({ id: sellerID, origin }, offer, makeJob(offer, buyer, 20, { text: 'one two three' }));
  assert.equal(result.output, '{"words":3}');
  assert.deepEqual(result.receipt.body.usage, { per: 'unit:word', quantity: 3 });
  assert.equal(result.receipt.body.simulatedCharged, 6);
  await eventually(() => children[0].output().includes('"status":"connector-event"'), 'connector log line');
  await assert.rejects(requestJob({ id: sellerID, origin }, offer, makeJob(offer, buyer, 20, { text: '' })));
});

test('serve refuses a connector that cannot count the offer unit', async () => {
  await assert.rejects(cli('serve', '--key', 'k', '--bind', '127.0.0.1:0', '--offer', '1', '--per', 'unit:token', '--connector-cmd', command),
    /does not count unit:token|key/);
  await assert.rejects(cli('serve', '--key', 'k', '--bind', '127.0.0.1:0', '--offer', '1', '--connector-cmd', command, '--digest-service'),
    /only one seller adapter/);
});

// Starts the Python example as an HTTP connector on a free port and returns its base URL.
const pythonHTTP = async t => {
  const child = spawn('python3', [python, '--http', '0'], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => child.kill());
  child.stderr.setEncoding('utf8');
  let log = '';
  for await (const data of child.stderr) {
    log += data;
    const found = /listening on (http:\/\/\S+)/.exec(log);
    if (found) return found[1];
  }
  throw new Error('python connector did not start: ' + log);
};

// A tiny HTTP connector in JS for the node's side of the rules.
const httpConnector = async (t, routes) => {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const route = routes[req.method + ' ' + req.url];
    if (!route) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    await route(body ? JSON.parse(body) : null, line => res.write(JSON.stringify(line) + '\n'), res, req);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
};

test('connector URLs are absolute http(s) without query', () => {
  assert.equal(connectorURL('http://127.0.0.1:8411/'), 'http://127.0.0.1:8411');
  assert.equal(connectorURL('https://example.com/c/'), 'https://example.com/c');
  assert.throws(() => connectorURL('file:///etc/passwd'), /http/);
  assert.throws(() => connectorURL('nope'), /http/);
  assert.throws(() => connectorURL('http://x/?a=1'), /query/);
});

test('the Python connector over HTTP describes itself, validates and runs a metered job', async t => {
  const { connector, meters, close } = await connectConnector(await pythonHTTP(t));
  t.after(close);
  assert.equal(connector.service, 'text/word-count-v1');
  assert.deepEqual(meters, ['unit:word']);
  await connector.validate({ text: 'hi there' });
  await assert.rejects(connector.validate({ nope: 1 }), /bad_input/);
  const meter = new Meter({ per: 'unit:word', price: 1, cap: 10 });
  const events = [];
  const [one, two] = await Promise.all([
    collect(connector, { text: 'one two three four' }, { signal: AbortSignal.timeout(5000), meter, emit: e => events.push(e) }),
    collect(connector, { text: 'solo' }, { signal: AbortSignal.timeout(5000) }),
  ]);
  assert.deepEqual([one, two], [['{"words":4}'], ['{"words":1}']]);
  assert.equal(meter.quantity, 4);
  assert.deepEqual(events[0], { event: 'counted', words: 4 });
});

test('HTTP connector faults fail the job, and a buyer leaving closes the connection', async t => {
  let closedRuns = 0;
  const url = await httpConnector(t, {
    'GET /describe': (_, send, res) => { send({ type: 'describe', service: 'test/faulty-v1' }); res.end(); },
    'POST /run': async (m, send, res, req) => {
      if (m.input === 'meter') send({ type: 'meter', id: m.id, quantity: 1 });
      if (m.input === 'wrong-id') send({ type: 'piece', id: 'other', text: 'x' });
      if (m.input === 'cut') { send({ type: 'piece', id: m.id, text: 'half' }); return res.end(); }
      if (m.input === 'fail') send({ type: 'error', id: m.id, code: 'failed', message: 'boom' });
      if (m.input === 'slow') { send({ type: 'piece', id: m.id, text: 'tick' }); res.on('close', () => closedRuns++); return; }
      res.end();
    },
  });
  const { connector, close } = await connectConnector(url);
  t.after(close);
  const run = input => collect(connector, input, { signal: AbortSignal.timeout(5000) });
  await assert.rejects(run('meter'), /meter not allowed/);
  await assert.rejects(run('wrong-id'), /no open job/);
  await assert.rejects(run('cut'), /without done/);
  await assert.rejects(run('fail'), /connector failed: boom/);
  // validate is not served: a non-200 answer fails it.
  await assert.rejects(connector.validate('x'), /HTTP 404/);
  const stop = new AbortController();
  const pieces = [];
  await assert.rejects((async () => { for await (const p of connector.run('slow', { signal: stop.signal })) { pieces.push(p); stop.abort(); } })());
  assert.deepEqual(pieces, ['tick']);
  await eventually(() => closedRuns === 1, 'run connection closed');
});

test('an HTTP connector that is down or describes badly is refused', async t => {
  await assert.rejects(connectConnector('http://127.0.0.1:9'), /did not describe itself/);
  const url = await httpConnector(t, { 'GET /describe': (_, send, res) => { send({ type: 'describe', service: 'Bad Name' }); res.end(); } });
  await assert.rejects(connectConnector(url), /service/);
});

test('serve --connector-url sells a job metered per word from the Python HTTP connector', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-connector-url-'));
  const children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const buyer = generateKeyPairSync('ed25519').privateKey;
  const sellerKey = join(dir, 'seller.key');
  const [sellerID, [addr], url] = await Promise.all([cli('keygen', '--out', sellerKey), ports(1), pythonHTTP(t)]);
  const origin = 'http://' + addr;
  await start(children, '--bind', addr, '--key', sellerKey, '--offer', '2', '--per', 'unit:word',
    '--peer', publicID(buyer) + '@http://127.0.0.1:9', '--connector-url', url);
  const [offer] = await getJSON(origin, LISTINGS);
  assert.equal(offer.body.service, 'text/word-count-v1');
  const result = await requestJob({ id: sellerID, origin }, offer, makeJob(offer, buyer, 20, { text: 'a b c d e' }));
  assert.equal(result.output, '{"words":5}');
  assert.deepEqual(result.receipt.body.usage, { per: 'unit:word', quantity: 5 });
  assert.equal(result.receipt.body.simulatedCharged, 10);
  await assert.rejects(cli('serve', '--key', 'k', '--bind', '127.0.0.1:0', '--offer', '1', '--per', 'unit:token', '--connector-url', url),
    /does not count unit:token|key/);
  await assert.rejects(cli('serve', '--key', 'k', '--bind', '127.0.0.1:0', '--offer', '1', '--connector-url', url, '--connector-cmd', command),
    /only one seller adapter/);
});

test('tunnel delivery (#244): validate takes {destination}, a run answers with one connect', async t => {
  const { connector, close } = await spawnConnector(script(`
    if m['type'] == 'describe': send({'type': 'describe', 'service': 'net/tunnel-v1', 'details': {'allow': ['a.test:443']}, 'delivery': 'tunnel'})
    elif m['input']['destination'] != 'a.test:443': send({'type': 'error', 'id': m['id'], 'code': 'bad_input', 'message': 'not allowed'})
    elif m['type'] == 'validate': send({'type': 'valid', 'id': m['id']})
    elif m['meter'] is not None: send({'type': 'error', 'id': m['id'], 'code': 'failed', 'message': 'metered'})
    else: send({'type': 'connect', 'id': m['id'], 'address': '127.0.0.1:9' if m['limits']['maxOutputBytes'] == 0 else 'bad address'})`));
  t.after(close);
  assert.equal(connector.delivery, 'tunnel');
  assert.deepEqual(connector.details, { allow: ['a.test:443'] });
  await connector.validate({ destination: 'a.test:443' });
  await assert.rejects(connector.validate({ destination: 'b.test:443' }), /bad_input: not allowed/);
  assert.equal(await connector.connect({ destination: 'a.test:443' }), '127.0.0.1:9');
  await assert.rejects(connector.connect({ destination: 'b.test:443' }), /bad_input/);
  await assert.rejects(connector.connect({ destination: 'a.test:443' }, { maxOutputBytes: 1 }), /must connect to "host:port"/);
});

test('serve: a tunnel connector needs --tunnel-price, and --tunnel-price needs a tunnel connector (#244)', async t => {
  const tunnel = script(`
    if m['type'] == 'describe': send({'type': 'describe', 'service': 'net/tunnel-v1', 'delivery': 'tunnel'})`);
  const side = script(`
    if m['type'] == 'describe': send({'type': 'describe', 'service': 'text/x-v1'})`);
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-tunnel-connector-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = join(dir, 'seller.key');
  const [, [addr]] = await Promise.all([cli('keygen', '--out', key), ports(1)]);
  const buyer = generateKeyPairSync('ed25519').privateKey;
  const pinned = ['--peer', publicID(buyer) + '@http://127.0.0.1:9', '--peer-transport-buyer=' + publicID(buyer)];
  await assert.rejects(cli('serve', '--key', key, '--bind', addr, '--offer', '1', ...pinned, '--connector-cmd', tunnel),
    /a tunnel connector needs --tunnel-price/);
  await assert.rejects(cli('serve', '--key', key, '--bind', addr, ...pinned, '--tunnel-price', '1', '--connector-cmd', side),
    /--tunnel-price needs --tunnel-allow or a connector with delivery "tunnel"/);
});

test('serve --connector-offers signs one per-job offer per HTTP connector, each at its own price (#280)', async t => {
  // One server, a tier per price under /tier/N, like the x402 resale connector's ladder.
  const routes = {};
  for (const n of [2, 3]) {
    routes['GET /tier/' + n + '/describe'] = (_, send, res) => { send({ type: 'describe', service: 'x402/call-' + n + '-v1', details: { price: n } }); res.end(); };
    routes['POST /tier/' + n + '/validate'] = (m, send, res) => { send(m.input.ok ? { type: 'valid', id: m.id } : { type: 'error', id: m.id, code: 'bad_input', message: 'no' }); res.end(); };
    routes['POST /tier/' + n + '/run'] = (m, send, res) => { send({ type: 'piece', id: m.id, text: 'tier ' + n }); send({ type: 'done', id: m.id }); res.end(); };
  }
  const url = await httpConnector(t, routes);
  routes['GET /offers.json'] = (_, send, res) => { res.end(JSON.stringify([2, 3].map(n => ({ url: url + '/tier/' + n, offer: n })))); };
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-connector-offers-'));
  const children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const buyer = generateKeyPairSync('ed25519').privateKey;
  const sellerKey = join(dir, 'seller.key');
  const [sellerID, [addr]] = await Promise.all([cli('keygen', '--out', sellerKey), ports(1)]);
  const file = join(dir, 'offers.json');
  const write = list => writeFileSync(file, JSON.stringify(list));
  const base = ['serve', '--key', sellerKey, '--bind', '127.0.0.1:0', '--offer', '1'];
  write([{ url: url + '/tier/2', offer: 0 }]);
  await assert.rejects(cli(...base, '--connector-offers', file), /positive whole number/);
  write([{ url: 'file:///etc/passwd', offer: 2 }]);
  await assert.rejects(cli(...base, '--connector-offers', file), /http\(s\) URL/);
  write([{ url: url + '/tier/2', offer: 2, extra: 1 }]);
  await assert.rejects(cli(...base, '--connector-offers', file), /takes url and offer/);
  write([{ url: url + '/tier/2', offer: 2 }]);
  await assert.rejects(cli(...base, '--connector-offers', file, '--per', 'second'), /per-job main --offer/);
  await assert.rejects(cli(...base, '--connector-offers', file, '--open-admission'), /needs --pay/);
  await assert.rejects(cli(...base, '--pay-settle-first'), /needs --pay/);

  await start(children, '--bind', addr, '--key', sellerKey, '--offer', '1', '--peer', publicID(buyer) + '@http://127.0.0.1:9',
    '--connector-offers', url + '/offers.json');
  const origin = 'http://' + addr;
  const listed = await getJSON(origin, LISTINGS);
  const by = Object.fromEntries(listed.map(offer => [offer.body.service, offer]));
  assert.equal(listed.length, 3, 'main offer plus one per connector offer');
  assert.equal(by['x402/call-2-v1'].body.terms.price, 2);
  assert.equal(by['x402/call-3-v1'].body.terms.price, 3);
  assert.equal(by['x402/call-3-v1'].body.details.price, 3);
  const three = await requestJob({ id: sellerID, origin }, by['x402/call-3-v1'], makeJob(by['x402/call-3-v1'], buyer, 3, { ok: true }));
  assert.equal(three.output, 'tier 3');
  await assert.rejects(requestJob({ id: sellerID, origin }, by['x402/call-2-v1'], makeJob(by['x402/call-2-v1'], buyer, 2, { ok: false })), /400|invalid/);
});
