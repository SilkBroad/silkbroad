// SPDX-License-Identifier: Apache-2.0
// An example side-delivery connector: the job's result is access (here a stub kubeconfig for a
// namespace), not the service itself. The node seals the grant to the buyer's one-time key, so only the
// buyer can read it. Run it with
//   silkbroad serve --key seller.key --bind 127.0.0.1:8401 --offer 5 --connector examples/connectors/kubeconfig-grant.mjs
// and buy with
//   silkbroad buy ... --service access/kubeconfig-v1 --input '{"namespace":"demo"}' --grant-out grant.json
// A real connector would create the namespace and a short-lived service-account token here, and meter
// the usage itself (see docs/DELIVERY.md). This stub only invents a token.
import { randomBytes } from 'node:crypto';

export default function kubeconfigGrant(config) {
  const server = config.server ?? 'https://k8s.example.invalid:6443';
  const ttl = config.ttlSeconds ?? 3600;
  const validate = input => {
    if (!input || typeof input !== 'object' || Object.keys(input).join() !== 'namespace' ||
      typeof input.namespace !== 'string' || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(input.namespace)) {
      throw new Error('expected { namespace } (DNS label)');
    }
  };
  return {
    service: 'access/kubeconfig-v1',
    details: { server, ttlSeconds: ttl },
    delivery: 'side',
    validate,
    async *run(input, { signal, emit }) {
      validate(input);
      signal.throwIfAborted();
      const expiresAt = Math.floor(Date.now() / 1000) + ttl;
      const token = randomBytes(24).toString('base64url');
      const kubeconfig = [
        'apiVersion: v1', 'kind: Config', 'clusters:', '- name: silkbroad', '  cluster:', '    server: ' + server,
        'users:', '- name: buyer', '  user:', '    token: ' + token,
        'contexts:', '- name: silkbroad', '  context:', '    cluster: silkbroad', '    user: buyer', '    namespace: ' + input.namespace,
        'current-context: silkbroad', '',
      ].join('\n');
      emit({ event: 'granted', namespace: input.namespace, expiresAt }); // never the token
      yield JSON.stringify({ kind: 'kubeconfig', expiresAt, namespace: input.namespace, kubeconfig });
    },
  };
}
