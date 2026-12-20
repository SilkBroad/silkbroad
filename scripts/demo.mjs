import { cli, eventually, withNodes } from '../support/local-demo.mjs';

await withNodes(async nodes => {
  const listing = async (origin, kind) => JSON.parse(await cli('list', '--node', origin))
    .find(ad => ad.body.side === kind);
  const [offer, bid] = await Promise.all([
    eventually(() => listing(nodes.buyerOrigin, 'offer'), 'buyer discovered an offer'),
    eventually(() => listing(nodes.sellerOrigin, 'bid'), 'seller discovered a bid'),
  ]);
  console.log('Independent seller: ' + nodes.sellerID);
  console.log('Independent buyer:  ' + nodes.buyerID);
  console.log('Buyer found an offer for ' + offer.body.terms.price + ' simulated credits per job');
  console.log('Seller found public, unfunded demand: ' + bid.body.details.requirements);
  const frames = (await cli('buy', '--node', nodes.buyerOrigin, '--key', nodes.buyerKey, '--peer=' + nodes.sellerPeer,
    '--cap', '4', '--prompt', 'Hello SilkBroad')).split('\n').map(JSON.parse);
  console.log('Verified streamed chunks: ' + JSON.stringify(frames.filter(f => f.kind === 'chunk').map(f => f.body.text)));
  const receipt = frames.at(-1);
  if (receipt.kind !== 'receipt') throw new Error('missing terminal receipt');
  console.log('Verified local simulation receipt: ' + receipt.body.simulatedCharged + ' simulated credits; no funds moved');
});
