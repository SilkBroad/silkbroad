// SPDX-License-Identifier: Apache-2.0
// An example session connector: yields a heartbeat until the session ends. Sell it by the second with
//   silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 1 --per second --step 1 \
//     --connector examples/connectors/heartbeat.mjs
// and buy at most N steps with `buy --service session/heartbeat-v1 --input '{}' --session --max-steps N`.
// The node stops it when the buyer's cap (price x step x N) is used up, the buyer leaves or the job expires.
export default function heartbeat(config) {
  const everyMs = config.everyMs ?? 250;
  const validate = input => {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) throw new Error('expected {}');
  };
  return {
    service: 'session/heartbeat-v1',
    details: { everyMs },
    validate,
    async *run(input, { signal }) {
      validate(input);
      while (!signal.aborted) {
        yield '.';
        await new Promise(resolve => {
          const timer = setTimeout(resolve, everyMs);
          signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
        });
      }
    },
  };
}
