import { checkListing, clock, envelopeID, insist } from './protocol.mjs';

export const MAX_REFERRALS_PER_RELAY = 8;
export const MAX_LOCAL_REFERRALS = 32;
export const MAX_REFERRAL_BODY = 32 * 1024;

export function readReferrals(records, { excluded = new Set(), now = clock() } = {}) {
  insist(Array.isArray(records) && records.length <= MAX_REFERRALS_PER_RELAY, 'too many referrals');
  const leads = new Map();
  for (const ad of records) {
    try {
      checkListing(ad, { now });
      if (!excluded.has(ad.publicKey)) leads.set(envelopeID(ad), ad);
    } catch { /* untrusted or expired advertisements are not discovered */ }
  }
  return leads;
}

export function currentReferrals(byNeighbor, now = clock()) {
  const leads = new Map();
  for (const batch of byNeighbor.values()) {
    for (const [id, ad] of batch) {
      if (ad.body.expiresAt > now) leads.set(id, ad);
      if (leads.size >= MAX_LOCAL_REFERRALS) return [...leads.values()];
    }
  }
  return [...leads.values()];
}
