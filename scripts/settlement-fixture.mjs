import { cli, eventually, withNodes } from '../support/local-demo.mjs';
import { envelopeID, insist, verify } from '../src/protocol.mjs';

await withNodes(async n => {
  await eventually(async () => JSON.parse(await cli('list', '--node', n.buyerOrigin)).length, 'seller offer');
  const frames = (await cli('buy', '--key', n.buyerKey, '--node', n.buyerOrigin, '--peer=' + n.sellerPeer,
    '--cap', '4', '--prompt', 'Synthetic settlement fixture')).split('\n').map(JSON.parse);
  const receipt = frames.at(-1);
  // buy has already checked quote, sequenced frames and their digest. Re-pin the terminal signer here.
  const { simulatedCharged, settlement } = verify(receipt, 'receipt', n.sellerID);
  insist(simulatedCharged === 3 && settlement === 'local-simulation-only', 'unexpected receipt for fixture');
  console.log(JSON.stringify({
    receiptId: '0x' + envelopeID(receipt),
    seller: n.sellerID, receipt,
    mockedPriceAtoms: simulatedCharged * 1000,
  }));
});
