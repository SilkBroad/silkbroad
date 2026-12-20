import { parseArgs } from 'node:util';
import { readBytes } from '../src/transport.mjs';
import { canonical, insist } from '../src/protocol.mjs';
import { assessClaim } from '../src/settlement/policy.mjs';

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true, options: { db: { type: 'string' } },
  });
  insist(positionals.length === 1, 'expected one settlement preview command');
  const [command] = positionals;
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readBytes(process.stdin, 16_384)));
  let result;
  if (command === 'claim-plan') {
    result = assessClaim(data);
  } else {
    insist(['approve', 'bind-lab-channel'].includes(command) && values.db && values.db !== ':memory:',
      'expected bind-lab-channel --db FILE, approve --db FILE or claim-plan');
    process.umask(0o077);
    const { SettlementJournal } = await import('../src/settlement/journal.mjs');
    const journal = new SettlementJournal(values.db);
    try {
      result = command === 'bind-lab-channel' ? journal.bindLabChannel(data) : journal.approve(data);
    } finally { journal.close(); }
  }
  console.log(canonical(result));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
