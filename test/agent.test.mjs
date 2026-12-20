import test from 'node:test';
import assert from 'node:assert/strict';
import { runBatch } from '../src/agent.mjs';
import { verify } from '../src/protocol.mjs';
import { cli, cliInput, eventually, withNodes } from '../support/local-demo.mjs';

test('batch validates the entire plan before buying and holds the uncertain cap on a missing receipt', async () => {
  const submitted = [];
  const submit = async ({ prompt, cap }) => {
    submitted.push([prompt, cap]);
    if (prompt === 'second') throw new Error('partial stream');
    return { receipt: { body: { simulatedCharged: 3 } } };
  };
  const plan = { prompts: ['first', 'second', 'third'], jobCap: 5, budget: 7 };
  await assert.rejects(runBatch({ ...plan, prompts: ['valid', ''] }, submit), /invalid prompt/);
  assert.deepEqual(submitted, []);
  const summary = await runBatch(plan, submit);
  assert.deepEqual(submitted, [['first', 5], ['second', 4]]);
  assert.deepEqual(summary, {
    type: 'batch-summary', status: 'unconfirmed-job', completed: 1, requested: 3,
    confirmedSimulatedSpend: 3, uncertainCap: 4, available: 0,
  });
});

test('batch receipt events carry the libp2p route a job was bought over (#180)', async () => {
  const events = [];
  const submit = async ({ prompt }) => ({ receipt: { body: { simulatedCharged: 1 } },
    ...(prompt === 'routed' ? { route: '/ip4/127.0.0.1/tcp/9/p2p/x' } : {}) });
  await runBatch({ prompts: ['routed', 'plain'], jobCap: 2, budget: 4, onEvent: e => events.push(e) }, submit);
  assert.deepEqual(events.map(e => e.route), ['/ip4/127.0.0.1/tcp/9/p2p/x', undefined]);
  assert.equal('route' in events[1], false);
});

test('the CLI buyer places successive orders but never exceeds a batch budget', async () => {
  await withNodes(async n => {
    await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'live seller');
    const buy = async budget => (await cliInput(JSON.stringify(['one', 'two', 'three']), 'buy-batch',
      '--node', n.buyerOrigin, '--key', n.buyerKey, '--peer=' + n.sellerPeer,
      '--cap', '5', '--budget', String(budget))).split('\n').map(JSON.parse);
    const events = await buy(7);
    const receipts = events.filter(e => e.type === 'receipt');
    assert.deepEqual(receipts.map(r => r.index), [0, 1]);
    assert.deepEqual(receipts.map(r => verify(r.envelope, 'receipt', n.sellerID).simulatedCharged), [3, 3]);
    assert.deepEqual(events.at(-1), {
      type: 'batch-summary', status: 'no-eligible-offer', completed: 2, requested: 3,
      confirmedSimulatedSpend: 6, uncertainCap: 0, available: 1,
    });
    const exact = await buy(6);
    assert.equal(exact.at(-1).status, 'budget-exhausted');
    assert.equal(exact.at(-1).confirmedSimulatedSpend, 6);
    const all = await buy(9);
    assert.equal(all.at(-1).status, 'completed');
    assert.equal(all.at(-1).confirmedSimulatedSpend, 9);
  });
});
