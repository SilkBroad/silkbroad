import test from 'node:test';
import assert from 'node:assert/strict';
import { cli, eventually, withNodes } from '../support/local-demo.mjs';
import { verify } from '../src/protocol.mjs';

test('two independent sellers see the same demand and the buyer selects under its cap without an auctioneer', async () => {
  await withNodes(async n => {
    const list = async origin => JSON.parse(await cli('list', '--node', origin));
    await eventually(async () => (await list(n.buyerOrigin)).length === 2, 'two competing offers');
    for (const origin of [n.sellerOrigin, n.competitorOrigin]) {
      const [demand] = await eventually(async () => {
        const ads = await list(origin);
        return ads.length ? ads : null;
      }, 'demand visible to each seller');
      assert.equal(verify(demand, 'listing', n.buyerID).side, 'bid');
    }
    const buy = async (cap, peers) => {
      const output = await cli('buy', '--node', n.buyerOrigin, '--key', n.buyerKey, '--cap', String(cap),
        '--prompt', 'Compare offers', ...peers.flatMap(peer => ['--peer', peer]));
      return JSON.parse(output.split('\n').at(-1));
    };
    for (const peers of [[n.sellerPeer, n.competitorPeer], [n.competitorPeer, n.sellerPeer]]) {
      const receipt = await buy(4, peers);
      assert.equal(verify(receipt, 'receipt', n.competitorID).simulatedCharged, 2);
      await assert.rejects(buy(1, peers), /no live, trusted mock offer/);
    }
    await assert.rejects(buy(2, [n.sellerPeer]), /no live, trusted mock offer/);
    assert.equal(verify(await buy(4, [n.sellerPeer]), 'receipt', n.sellerID).simulatedCharged, 3);
  }, { competitorPrice: 2 });
});
