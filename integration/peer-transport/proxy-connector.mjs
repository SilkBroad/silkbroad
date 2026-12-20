// SPDX-License-Identifier: Apache-2.0
// The allow-list proxy as a tunnel connector (#244, spec/connectors.md "Tunnel delivery"). `serve --tunnel-allow`
// loads it: it takes only the listed "host:port" destinations and connects each tunnel straight to its destination.
// Any other tunnel connector (a JSON-lines process, an HTTP endpoint) plugs into the tunnel transport the same way.
import { insist } from '../../src/protocol.mjs';
import { checkDestination, TUNNEL_SERVICE } from './tunnel.mjs';

export function proxyConnector({ allow }) {
  insist(Array.isArray(allow) && allow.length > 0, 'tunnels need at least one allowed destination');
  for (const destination of allow) {
    const at = typeof destination === 'string' ? destination.lastIndexOf(':') : -1;
    insist(at > 0 && checkDestination({ host: destination.slice(0, at), port: Number(destination.slice(at + 1)) }) === destination,
      'invalid tunnel destination ' + JSON.stringify(destination));
  }
  const allowed = new Set(allow);
  const check = input => {
    insist(allowed.has(input?.destination), 'destination not allowed by this seller');
    return input.destination;
  };
  return {
    service: TUNNEL_SERVICE, details: {}, delivery: 'tunnel',
    async validate(input) { check(input); },
    async connect(input) { return check(input); },
  };
}
