#!/usr/bin/env node
// Creates one disposable TEST-ONLY EVM key file (mode 0600) and prints only its address.
import { writeFileSync } from 'node:fs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const out = process.argv[2];
if (!out) { console.error('usage: wallet.mjs /private/path/outside/the/repo.evmkey'); process.exit(2); }
const key = generatePrivateKey();
writeFileSync(out, key + '\n', { flag: 'wx', mode: 0o600 });
console.log(privateKeyToAccount(key).address);
