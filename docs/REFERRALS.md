# Local listing referrals

Enable `serve --referrals` on a node to publish a bounded subset of the
listings it got directly from pinned neighbors and to ask its own pinned
neighbors for their referrals. The original publisher signs the advertisement;
a relay cannot change its key, origin, terms, or expiry without invalidating
it. Enabling the feature redistributes these public advertisements, including
any public bid text; don't use private data in bids or listings.

A node polls at most one configured referral endpoint per second, never an
address from a referral. Each pinned neighbor contributes at most eight
records and its response must fit in 32 KiB. The reader excludes its own key
and its direct neighbors' keys from leads, verifies original signatures,
drops expired offers, and deduplicates by envelope hash. The local view
returns up to 32 live leads; nodes relay only direct listings, not leads
they learned via referrals. Restarting clears the view.

Use `silkbroad discover --node URL` (and the normal `--node-cert` pin for HTTPS)
to inspect leads, and `silkbroad list --node URL` to inspect directly pinned
peers. The optional report policy works in both views. A referral is not
permission to send a prompt or contract a job. Verify a lead's key, endpoint
and transport certificate independently before configuring it as a direct peer.
The buyer's normal purchasing commands never read the referrals endpoint.

Tested with five separately keyed local processes: a buyer learned about
different sellers via two independently configured neighbors while neither
seller entered its direct catalog. A separate test monitored a signed
lead's advertised endpoint and observed no requests. This proves a local
discovery path without a global catalog, not Internet bootstrap, NAT traversal,
automatic trust establishment, arbitrary hops or Sybil resistance.
