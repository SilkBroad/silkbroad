// Address policy for routes beyond loopback. Never changes the default loopback policy.
import { isIPv4 } from 'node:net';
import { readlink } from 'node:fs/promises';
import { insist, keys } from '../../src/protocol.mjs';
const branded = new WeakSet();
export const ADDRESS = /^\/ip4\/([0-9.]+)\/tcp\/(0|[1-9][0-9]{0,4})(?:\/p2p\/([A-Za-z0-9]+))?(?:\/p2p-circuit(?:\/p2p\/([A-Za-z0-9]+))?)?$/;
export function validateNetwork(config) {
  keys(config, 'labOnly', 'allowedHosts', 'listen', 'announce');
  insist(config.labOnly === true, 'explicit guest lab acknowledgement required');
  insist(Array.isArray(config.allowedHosts) && config.allowedHosts.length > 0 && config.allowedHosts.length <= 32,
    'expected 1–32 explicit guest IPv4 hosts');
  const hosts = [...config.allowedHosts];
  insist(new Set(hosts).size === hosts.length && hosts.every(host => isIPv4(host) &&
    Number(host.split('.')[0]) > 0 && Number(host.split('.')[0]) < 224 && host !== '255.255.255.255'), 'invalid guest host allowlist');
  const valid = (text, allowZero) => {
    if (typeof text !== 'string' || text.length > 512) return false;
    const match = ADDRESS.exec(text);
    return !!match && hosts.includes(match[1]) && Number(match[2]) <= 65535 && (allowZero || Number(match[2]) > 0);
  };
  insist(valid(config.listen, true) && !config.listen.includes('/p2p'), 'invalid explicit guest TCP listen address');
  insist(Array.isArray(config.announce) && config.announce.length <= 4 && config.announce.every(text =>
    valid(text, false) && !text.includes('/p2p')), 'invalid guest announce addresses');
  return { hosts, listen: config.listen, announce: [...config.announce], accepts: valid };
}
export async function guestNetwork(config) {
  const parsed = validateNetwork(config);
  if (parsed.hosts.some(host => host !== '127.0.0.1')) {
    const [self, initial] = await Promise.all([readlink('/proc/self/ns/net'), readlink('/proc/1/ns/net')]);
    insist(self !== initial, 'non-loopback guest lab requires a separate Linux network namespace');
  }
  // TCP binds the exact configured address; an unassigned interface fails there.
  // Avoid OS interface enumeration, which some cloud sandboxes disallow.
  Object.freeze(parsed.hosts); Object.freeze(parsed.announce);
  const policy = Object.freeze(parsed);
  branded.add(policy);
  return policy;
}
export function checkedNetwork(policy) {
  insist(policy && branded.has(policy), 'expected a validated guest namespace policy');
  return policy;
}
