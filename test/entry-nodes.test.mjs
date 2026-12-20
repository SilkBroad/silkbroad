import test from 'node:test';
import assert from 'node:assert/strict';
import { ENTRY_NODES } from '../src/entry-nodes.mjs';
import { publicKey } from '../src/protocol.mjs';

// serve --gossip-peer entry expands to this list (#241); the libp2p route checks run in integration/peer-transport.
test('public entry points are valid, distinct node keys with wss routes and https origins', () => {
  assert.ok(ENTRY_NODES.length > 0);
  assert.equal(new Set(ENTRY_NODES.map(n => n.id)).size, ENTRY_NODES.length);
  for (const { id, route, origin } of ENTRY_NODES) {
    publicKey(id);
    assert.match(route, /^\/dns4\/[^/]+\/tcp\/443\/wss\/p2p\/12D3KooW\w+$/);
    assert.match(origin, /^https:\/\/[^/]+$/);
  }
});
