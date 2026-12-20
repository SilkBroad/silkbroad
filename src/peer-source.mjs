import { filterOffers, makeJob, requestJob } from './buyer.mjs';
import { inferenceTarget, validatePrompt } from './inference.mjs';
import { insist, integer, loopback, MAX_CREDITS, MAX_MESSAGE, publicID, publicKey } from './protocol.mjs';
import { getJSON, LISTINGS } from './transport.mjs';

// A seller that fulfills each job by buying the same job from one pinned SilkBroad
// seller. Its own offer is an ordinary mock offer: buyers see this seller's price and
// signature only, and the source seller needs no notice or permission.
// p2p (#197): the integration/peer-transport module; each job then goes over the libp2p route the source signed
// into its offer, and over HTTP when the offer has none or it is unreachable. onRoute(route) reports a routed job.
export function peerSource({ key, source, sourceCap, p2p, onRoute = () => {} }) {
  const self = publicID(key);
  publicKey(source.id);
  loopback(source.origin);
  insist(source.id !== self, 'a seller cannot source from its own key');
  integer(sourceCap, 0, MAX_CREDITS, 'source cap');
  const target = inferenceTarget();
  const { service: id, ...details } = target;
  return {
    id, details, validate: validatePrompt,
    async *stream(input, signal) {
      validatePrompt(input);
      signal.throwIfAborted();
      const catalog = await getJSON(source.origin, LISTINGS, 2 * MAX_MESSAGE + 10, 750, source.certificate);
      const [offer] = filterOffers(catalog, [source], sourceCap, target);
      insist(offer, 'no signed offer from the source seller within the source cap');
      signal.throwIfAborted();
      // Buffer the bounded result until the source's receipt and digest are verified.
      const routed = p2p && await p2p.buyOverPeerTransport({ catalog: [offer], key, peers: [source], cap: sourceCap, prompt: input.prompt });
      let output;
      if (routed) {
        onRoute(routed.route);
        ({ output } = routed);
      } else {
        signal.throwIfAborted();
        const request = makeJob(offer, key, sourceCap, { prompt: input.prompt });
        ({ output } = await requestJob(source, offer, request, undefined, signal));
      }
      const chars = [...output];
      for (let index = 0; index < chars.length; index += 32) {
        signal.throwIfAborted();
        yield chars.slice(index, index + 32).join('');
      }
    },
  };
}
