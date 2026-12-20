import { filterOffers, makeJob } from '../../src/buyer.mjs';
import { inferenceTarget, validatePrompt } from '../../src/inference.mjs';
import { checkListing, encode, envelopeID, insist, integer, MAX_CREDITS, publicID } from '../../src/protocol.mjs';
import { isSubscription } from '../../src/passes.mjs';
import { peerID, requestPeerJob } from './transport.mjs';

// Process-local simulation only. An unconfirmed attempt blocks further dispatch.
export function createPeerBuyer({ node, key, totalCap, relayKeys = [], network, request = requestPeerJob }) {
  integer(totalCap, 0, MAX_CREDITS, 'total simulated cap');
  insist(typeof request === 'function', 'request must be a trusted local request function');
  insist(node.peerId.toString() === peerID(publicID(key)), 'wrong buyer key');
  let charged = 0, held = 0, active = false, uncertain = false, dispatches = 0;
  const status = () => ({ totalCap, charged, held, available: totalCap - charged - held, active, uncertain, dispatches });
  return Object.freeze({
    status,
    // A prompt buy names service/model; a connector buy (#168) passes its own input object and exact target instead.
    async buy({ peer, offer, route, service, model, prompt, input, target: wanted, maxPrice, onChunk, onUsage, observe = () => {}, signal, connectionId, onPrepared = () => {}, pay, pass }) {
      insist(!active && !uncertain, 'previous attempt is active or unconfirmed; no retry or alternate dispatch');
      integer(maxPrice, 0, totalCap - charged, 'available local cap');
      insist((input === undefined) === (wanted === undefined) && (input === undefined || prompt === undefined), 'pass a prompt, or an input with its target');
      if (input === undefined) validatePrompt({ prompt });
      else insist(input && typeof input === 'object' && !Array.isArray(input) && typeof wanted?.service === 'string', 'input must be an object with a service target');
      const target = input === undefined ? inferenceTarget(service, model) : { ...wanted };
      const jobInput = input === undefined ? { prompt } : JSON.parse(encode(input).toString());
      // Snapshot untrusted caller data before the first await.
      const pin = { ...peer };
      const ad = JSON.parse(encode(offer).toString());
      const body = checkListing(ad, { peer: pin });
      insist(!body.details.quoteRequired && !body.details.quoteAcceptanceRequired, 'quote-required offer unsupported here');
      // A pass job (#186) signs a zero cap on the pass seller's subscription offer; the pass pays for it.
      insist(pass === undefined || (maxPrice === 0 && isSubscription(ad)), 'a pass job is a zero-cap job on a subscription offer');
      insist(filterOffers([ad], [pin], pass === undefined ? maxPrice : MAX_CREDITS, target).length === 1, 'no exact trusted offer within cap');
      const job = makeJob(ad, key, maxPrice, jobInput);
      held = maxPrice;
      active = true;
      try {
        await onPrepared(JSON.parse(encode({ peer: pin, offer: ad, job }).toString()));
        const result = await request({ node, peer: pin, offer: ad, job, route, relayKeys, onChunk, onUsage, signal, network, connectionId, pay, pass,
          observe(event) { if (event.event === 'dispatch') dispatches++; observe(event); } });
        charged += result.receipt.body.simulatedCharged;
        held = 0;
        return { selectedSeller: pin.id, listingID: envelopeID(ad), job, ...result };
      } catch (error) {
        uncertain = true; // even a pre-dispatch transport error is conservatively held
        throw error;
      } finally { active = false; }
    },
  });
}
