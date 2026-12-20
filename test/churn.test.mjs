import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { cli, eventually, ports, start, stopNodes } from '../support/local-demo.mjs';
import { makeJob, requestJob } from '../src/buyer.mjs';
import { checkListing, clock, envelopeID, loadKey, parsePeer, sha256, verify } from '../src/protocol.mjs';
import { getJSON, LISTINGS } from '../src/transport.mjs';

const daemonEntry = fileURLToPath(new URL('../support/fake-ollama.mjs', import.meta.url));
const connectorEntry = fileURLToPath(new URL('../support/fake-ollama-connector.mjs', import.meta.url));
const entry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const list = async node => JSON.parse(await cli('list', '--node', node.origin));
const discover = async node => JSON.parse(await cli('discover', '--node', node.origin));

async function fixture(t, count) {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-churn-'));
  const children = [];
  t.after(async () => {
    await stopNodes(children);
    await rm(dir, { recursive: true, force: true });
  });
  const roles = await Promise.all((await ports(count)).map(async (bind, i) => {
    const key = join(dir, 'peer-' + i);
    const id = await cli('keygen', '--out', key);
    const origin = 'http://' + bind;
    return { bind, key, id, origin, peer: id + '@' + origin };
  }));
  async function serve(role, args, now) {
    if (now === undefined) {
      const index = children.length;
      await start(children, '--bind', role.bind, '--key', role.key, ...args);
      role.child = children[index];
    } else {
      // Hold the wall clock at one real second across two boots. Without this,
      // a slow test host can hide deterministic same-second listing reuse.
      const hook = 'data:text/javascript,' + encodeURIComponent('Date.now = () => ' + now * 1000);
      const child = spawn(process.execPath, ['--import', hook, entry, 'serve',
        '--bind', role.bind, '--key', role.key, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(child);
      role.child = child;
      let stdout = '', stderr = '';
      child.stdout.on('data', bytes => { stdout += bytes; });
      child.stderr.on('data', bytes => { stderr += bytes; });
      await eventually(() => {
        assert.equal(child.exitCode, null, stderr);
        return stdout.includes('\n') && JSON.parse(stdout.split('\n')[0]).status === 'listening';
      }, 'CLI startup at fixed second', 160);
    }
    return role;
  }
  async function kill(role) {
    const closed = once(role.child, 'close');
    role.child.kill('SIGKILL');
    await closed;
  }
  return { roles, serve, kill, children };
}

function buying(children, buyer, peers, prompt, onFrame = () => {}, extra = []) {
  const child = spawn(process.execPath, [entry, 'buy', '--node', buyer.origin, '--key', buyer.key,
    '--cap', '4', '--prompt', prompt, ...peers.flatMap(peer => ['--peer=' + peer.peer]), ...extra],
  { stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  const frames = [];
  let stderr = '', callbackError;
  child.stderr.on('data', bytes => { stderr += bytes; });
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      const frame = JSON.parse(line);
      frames.push(frame);
      onFrame(frame);
    } catch (error) { callbackError = error; child.kill('SIGKILL'); }
  });
  const done = (async () => {
    const [code, signal] = await once(child, 'close');
    if (callbackError) throw callbackError;
    return { code, signal, frames, stderr };
  })();
  return { child, frames, done };
}

function confirmed(result, seller, prompt, price, expected = 'mock: ' + prompt) {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.signal, null);
  const chunks = result.frames.slice(0, -1);
  assert.ok(chunks.length > 1);
  const receipt = verify(result.frames.at(-1), 'receipt', seller.id);
  const output = chunks.map((env, seq) => {
    const body = verify(env, 'chunk', seller.id);
    assert.equal(body.seq, seq);
    assert.equal(body.requestHash, receipt.requestHash);
    return body.text;
  }).join('');
  assert.equal(output, expected);
  assert.equal(receipt.seq, chunks.length);
  assert.equal(receipt.outputHash, sha256(Buffer.from(output)));
  assert.equal(receipt.simulatedCharged, price);
  assert.equal(receipt.settlement, 'local-simulation-only');
}

test('killing and refreshing a relay preserves signed leads and direct CLI trading', { timeout: 20000 }, async t => {
  const { roles: [buyer, seller, relay, lead], serve, kill, children } = await fixture(t, 4);
  await serve(lead, ['--offer', '3']);
  await serve(relay, ['--peer=' + lead.peer, '--referrals']);
  await serve(seller, ['--offer', '3', '--peer=' + buyer.peer]);
  await serve(buyer, ['--peer=' + seller.peer, '--peer=' + relay.peer, '--referrals']);
  const [original] = await eventually(async () => {
    const rows = await discover(buyer);
    return rows.length === 1 && rows;
  }, 'original relayed listing', 200);
  const [source] = await getJSON(lead.origin, LISTINGS);
  assert.deepEqual(original, source);
  checkListing(original, { peer: parsePeer(lead.peer) });
  await eventually(async () => (await list(buyer)).length === 1, 'direct seller');
  let dropped = false;
  let relayClosed;
  const prompt = 'relay loss during direct delivery '.repeat(10);
  const trade = buying(children, buyer, [seller], prompt, frame => {
    if (!dropped && frame.kind === 'chunk') {
      dropped = true;
      relayClosed = once(relay.child, 'close');
      relay.child.kill('SIGKILL');
    }
  });
  confirmed(await trade.done, seller, prompt, 3);
  assert.ok(dropped);
  await relayClosed;
  assert.deepEqual(await discover(buyer), [original]);
  assert.ok((await list(buyer)).every(env => env.publicKey !== lead.id));

  await kill(lead);
  await serve(lead, ['--offer', '4']);
  await serve(relay, ['--peer=' + lead.peer, '--referrals']);
  const [refreshed] = await eventually(async () => {
    const rows = await discover(buyer);
    return rows.length === 1 && rows[0].body.terms.price === 4 && rows;
  }, 'fresh lead after relay restart', 200);
  assert.deepEqual(refreshed, (await getJSON(lead.origin, LISTINGS))[0]);
  assert.notEqual(envelopeID(original), envelopeID(refreshed));
  checkListing(refreshed, { peer: parsePeer(lead.peer) });
  confirmed(await buying(children, buyer, [seller], 'after relay refresh').done, seller, 'after relay refresh', 3);
});

test('same-identity seller restart in the same second rejects the prior signed job and requires a fresh offer',
  { timeout: 15000 }, async t => {
    const { roles: [buyer, seller], serve, kill, children } = await fixture(t, 2);
    const now = clock();
    const args = ['--offer', '3', '--peer=' + buyer.peer];
    await serve(seller, args, now);
    await serve(buyer, ['--peer=' + seller.peer]);
    const [original] = await eventually(async () => {
      const rows = await list(buyer);
      return rows.length === 1 && rows;
    }, 'pre-restart offer');
    const peer = parsePeer(seller.peer);
    const job = makeJob(original, loadKey(buyer.key), 4, { prompt: 'before restart' });
    assert.equal((await requestJob(peer, original, job)).output, 'mock: before restart');
    await kill(seller);
    await serve(seller, args, now);
    // Replay memory is process-local, so the offer binding must change even
    // when identity, endpoint, terms and the listing timestamp are unchanged.
    await assert.rejects(requestJob(peer, original, job), /HTTP 404.*unknown_offer_or_service/);
    const [fresh] = await eventually(async () => {
      const rows = await list(buyer);
      return rows.length === 1 && envelopeID(rows[0]) !== envelopeID(original) && rows;
    }, 'new offer from same seller');
    assert.equal(fresh.publicKey, original.publicKey);
    assert.equal(fresh.body.origin, original.body.origin);
    assert.equal(fresh.body.issuedAt, original.body.issuedAt);
    checkListing(fresh, { peer });
    confirmed(await buying(children, buyer, [seller], 'after seller restart').done, seller, 'after seller restart', 3);
  });

async function upstream(children) {
  const child = spawn(process.execPath, [daemonEntry], { stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  const events = [];
  createInterface({ input: child.stdout }).on('line', line => events.push(JSON.parse(line)));
  const { port } = await eventually(() => events.find(event => event.event === 'ready'), 'local fixture daemon');
  return { events, args: ['--connector-cmd', [process.execPath, connectorEntry, '--model', 'fixture:unit', '--port', port].join(' ')] };
}

test('a killed seller leaves an unconfirmed CLI stream; a separate request can explicitly select the surviving seller',
  { timeout: 15000 }, async t => {
    const { roles: [buyer, cheap, survivor], serve, children } = await fixture(t, 3);
    const cheapUpstream = await upstream(children), survivorUpstream = await upstream(children);
    const selection = ['--service', 'inference/ollama-v1', '--model', 'fixture:unit'];
    await serve(cheap, ['--offer', '2', '--peer=' + buyer.peer, ...cheapUpstream.args]);
    await serve(survivor, ['--offer', '3', '--peer=' + buyer.peer, ...survivorUpstream.args]);
    await serve(buyer, ['--peer=' + cheap.peer, '--peer=' + survivor.peer]);
    await eventually(async () => (await list(buyer)).length === 2, 'both sellers');
    let dropped = false, killed;
    const prompt = 'cancel'; // fixture emits one chunk and holds the stream open
    const trade = buying(children, buyer, [cheap, survivor], prompt, frame => {
      if (!dropped && frame.kind === 'chunk') {
        dropped = true;
        killed = once(cheap.child, 'close');
        cheap.child.kill('SIGKILL');
      }
    }, selection);
    const interrupted = await trade.done;
    await killed;
    assert.ok(dropped);
    assert.equal(interrupted.code, 1);
    assert.ok(interrupted.frames.length > 0);
    assert.ok(interrupted.stderr.trim());
    const first = verify(interrupted.frames[0], 'chunk', cheap.id);
    interrupted.frames.forEach((env, seq) => {
      const body = verify(env, 'chunk', cheap.id);
      assert.equal(body.seq, seq);
      assert.equal(body.requestHash, first.requestHash);
    });
    assert.ok(interrupted.frames.every(env => env.kind === 'chunk'));
    // Success or automatic fallback would append a receipt or a second
    // seller's frames. The failed command's output stays unconfirmed.
    assert.equal(cheapUpstream.events.filter(event => event.event === 'generate').length, 1);
    assert.equal(survivorUpstream.events.filter(event => event.event === 'generate').length, 0);
    // A still-unexpired cheap listing is not permission to retry its job or
    // silently forward the prompt to another seller after connection loss.
    const disconnected = await buying(children, buyer, [cheap, survivor], prompt, undefined, selection).done;
    assert.equal(disconnected.code, 1);
    assert.deepEqual(disconnected.frames, []);
    assert.equal(survivorUpstream.events.filter(event => event.event === 'generate').length, 0);
    const nextPrompt = 'fixture prompt 🦙';
    const next = await buying(children, buyer, [survivor], nextPrompt, undefined, selection).done;
    confirmed(next, survivor, nextPrompt, 3, 'local 🦙 reply');
    assert.notEqual(next.frames.at(-1).body.requestHash, first.requestHash);
    assert.equal(survivorUpstream.events.filter(event => event.event === 'generate').length, 1);
  });
