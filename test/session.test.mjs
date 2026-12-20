// SPDX-License-Identifier: Apache-2.0
// Sessions (#104): buy --session --max-steps N buys at most N steps of a per-second offer; the seller stops
// when the job's cap is used up and the receipt bills the seconds used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sessionCap } from '../src/buyer.mjs';
import { getJSON, LISTINGS } from '../src/transport.mjs';
import { cli, eventually, ports, start, stopNodes } from '../support/local-demo.mjs';

const example = fileURLToPath(new URL('../examples/connectors/heartbeat.mjs', import.meta.url));
const offer = (price, per, step) => ({ body: { terms: { unit: 'simulated-credit', per, price }, details: step === undefined ? {} : { step } } });

test('a session cap is price x step x steps, never above the buyer cap', () => {
  assert.equal(sessionCap(offer(2, 'second', 3), 100, 4), 24);
  assert.equal(sessionCap(offer(2, 'second', 3), 10, 4), 10);
  assert.throws(() => sessionCap(offer(2, 'second'), 10, 4), /session/);
  assert.throws(() => sessionCap(offer(2, 'unit:call', 1), 10, 4), /session/);
  assert.throws(() => sessionCap(offer(0, 'second', 1), 10, 4), /session/);
});

test('buy --session --max-steps ends the session at N steps, or earlier when the cap runs out', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'silkbroad-session-'));
  const children = [];
  t.after(async () => { await stopNodes(children); await rm(dir, { recursive: true, force: true }); });
  const buyerKey = join(dir, 'buyer.key'), sellerKey = join(dir, 'seller.key');
  const [sellerID, buyerID, [sellerAddr, buyerAddr]] = await Promise.all([cli('keygen', '--out', sellerKey), cli('keygen', '--out', buyerKey), ports(2)]);
  const origin = 'http://' + sellerAddr, buyerOrigin = 'http://' + buyerAddr;
  const peer = sellerID.trim() + '@' + origin;
  await start(children, '--bind', sellerAddr, '--key', sellerKey, '--offer', '2', '--per', 'second', '--step', '1',
    '--peer', buyerID.trim() + '@' + buyerOrigin, '--connector', example);
  await start(children, '--bind', buyerAddr, '--key', buyerKey, '--peer', peer);
  const [listing] = await getJSON(origin, LISTINGS);
  assert.equal(listing.body.service, 'session/heartbeat-v1');
  await eventually(async () => JSON.parse(await cli('list', '--node', buyerOrigin)).length, 'buyer view');
  const session = async cap => (await cli('buy', '--node', buyerOrigin, '--key', buyerKey, '--peer', peer, '--cap', String(cap),
    '--service', 'session/heartbeat-v1', '--input', '{}', '--session', '--max-steps', '2'))
    .trim().split('\n').map(line => JSON.parse(line));

  // Plenty of credit: the session stops at 2 steps of 1 s, billed 2 x 2.
  const full = await session(100);
  const receipt = full.at(-1);
  assert.equal(receipt.kind, 'receipt');
  assert.deepEqual(receipt.body.usage, { per: 'second', quantity: 2 });
  assert.equal(receipt.body.simulatedCharged, 4);
  const steps = full.filter(line => line.status === 'session-usage');
  assert.ok(steps.length >= 1, 'signed steps were printed');
  steps.forEach((s, i) => { assert.equal(s.step, i + 1); assert.equal(s.simulatedCharged, 2 * s.quantity); });
  assert.ok(steps.at(-1).quantity <= receipt.body.usage.quantity);

  // Credit for one second only: the seller stops after it, and the receipt matches the step used.
  const short = (await session(3)).at(-1);
  assert.deepEqual(short.body.usage, { per: 'second', quantity: 1 });
  assert.equal(short.body.simulatedCharged, 2);

  await assert.rejects(cli('buy', '--node', buyerOrigin, '--key', buyerKey, '--peer', peer, '--cap', '9',
    '--service', 'session/heartbeat-v1', '--input', '{}', '--session'), /--max-steps/);
});
