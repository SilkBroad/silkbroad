import { readBytes } from '../src/transport.mjs';
import { canonical } from '../src/protocol.mjs';
import { readAnvilChannel } from '../src/settlement/anvil.mjs';

try {
  const params = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readBytes(process.stdin, 8192)));
  // Accept serializable configuration only. Time comes from this process.
  delete params.time;
  console.log(canonical(await readAnvilChannel(params)));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
