// SPDX-License-Identifier: Apache-2.0
// An example SilkBroad connector: counts words in a text. Run it with
//   silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 2 --connector examples/connectors/word-count.mjs
// Optional --connector-config FILE passes a JSON object to the default export.
export default function wordCount(config) {
  const maxText = config.maxText ?? 2048;
  const validate = input => {
    if (!input || typeof input !== 'object' || Object.keys(input).join() !== 'text') throw new Error('expected { text }');
    if (typeof input.text !== 'string' || input.text.length < 1 || Buffer.byteLength(input.text) > maxText) {
      throw new Error('text must be 1-' + maxText + ' bytes');
    }
  };
  return {
    service: 'text/word-count-v1',
    details: { maxText },
    delivery: 'on-protocol',
    validate,
    async *run(input, { signal, meter, emit }) {
      validate(input);
      signal.throwIfAborted();
      const words = input.text.split(/\s+/).filter(Boolean).length;
      // Metered offers (`serve --per unit:word`) charge per word; count before yielding.
      if (meter?.per === 'unit:word') meter.add(words);
      emit({ event: 'counted', words });
      yield JSON.stringify({ words });
    },
  };
}
