// deploy/k3s ships a runnable entry point: the manifest's exact serve arguments start a hub, secrets stay out of the files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { cli, ports } from '../support/local-demo.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = readFileSync(join(root, 'deploy/k3s/silkbroad.yaml'), 'utf8');
const dockerfile = readFileSync(join(root, 'deploy/k3s/Dockerfile'), 'utf8');
const serveArgs = JSON.parse(manifest.match(/^ {10}args: (\["serve".*\])$/m)[1]);
const hasPeerTransport = existsSync(join(root, 'integration/peer-transport/node_modules/libp2p'));

test('the manifest keeps keys and tokens in Kubernetes secrets and the node on loopback', () => {
  assert.match(manifest, /secretName: silkbroad-node-key/);
  assert.match(manifest, /secretKeyRef:\n\s+name: silkbroad-tunnel/);
  assert.doesNotMatch(manifest, /BEGIN|PRIVATE/);
  assert.equal(serveArgs[serveArgs.indexOf('--bind') + 1], '127.0.0.1:8080');
  assert.ok(serveArgs.includes('--gossip-open'));
  for (const port of ['8080', '4002']) assert.match(readFileSync(join(root, 'deploy/k3s/README.md'), 'utf8'), new RegExp(`localhost:${port}`));
});

test('the manifest runs the image CI publishes to GHCR', () => {
  const workflow = readFileSync(join(root, '.github/workflows/image.yml'), 'utf8');
  const image = workflow.match(/^ {6}IMAGE: (\S+)$/m)[1];
  assert.match(manifest, new RegExp(`image: ${image.replaceAll('.', '\\.')}:main\n\\s+imagePullPolicy: Always`));
  assert.match(workflow, /branches: \[main\]/);
  assert.match(workflow, /-f deploy\/k3s\/Dockerfile/);
  assert.match(workflow, /secrets\.GITHUB_TOKEN/);
});

test('the image carries every file serve --peer-transport loads', () => {
  for (const line of ['COPY src src', 'COPY integration/peer-transport/*.mjs integration/peer-transport/', 'npm ci --omit=dev'])
    assert.ok(dockerfile.includes(line), line);
  assert.match(dockerfile, /ENTRYPOINT \["node", "src\/cli\.mjs"\]/);
});

test('the manifest serve arguments start an open gossip hub', { skip: !hasPeerTransport && 'run npm ci in integration/peer-transport' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'silkbroad-k3s-'));
  const keyFile = join(dir, 'node.key');
  await cli('keygen', '--out', keyFile);
  const [bind] = await ports(1);
  const args = serveArgs.map(a => ({ '/keys/node.key': keyFile, '127.0.0.1:8080': bind, '4002': '0' })[a] ?? a);
  const child = spawn(process.execPath, [join(root, 'src/cli.mjs'), ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const seen = {};
    for await (const line of createInterface({ input: child.stdout })) {
      Object.assign(seen, JSON.parse(line));
      if (seen.wsRoute) break;
    }
    assert.equal(seen.id, (await cli('id', '--key', keyFile)));
    assert.match(seen.wsRoute, /^\/ip4\/127\.0\.0\.1\/tcp\/\d+\/ws\/p2p\//);
    assert.equal((await fetch(`http://${bind}/v1/listings`)).status, 200);
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CI publishes arm64 images with a build-ordered tag for Flux image automation', () => {
  const workflow = readFileSync(join(root, '.github/workflows/image.yml'), 'utf8');
  assert.match(workflow, /--platform linux\/amd64,linux\/arm64 --push/);
  assert.match(workflow, /-t "\$IMAGE:main-\$SHA-\$\(date -u \+%s\)"/);
  assert.match(dockerfile, /^FROM --platform=\$BUILDPLATFORM node:22-slim AS deps$/m);
});

test('CI builds the node image only when a file in it changes, and always then', () => {
  const workflow = readFileSync(join(root, '.github/workflows/image.yml'), 'utf8');
  const paths = [...workflow.match(/^ {4}paths:\n((?: {6}- '.+'\n)+)/m)[1].matchAll(/- '(.+)'/g)].map(m => m[1]);
  const covered = file => paths.some(p => p.endsWith('/**') ? `${file}/`.startsWith(p.slice(0, -2)) : p === file);
  const copied = [...dockerfile.matchAll(/^COPY (?!--from)(.+) \S+$/gm)].flatMap(m => m[1].split(' '));
  assert.ok(copied.includes('src'));
  for (const file of [...copied, 'deploy/k3s/Dockerfile']) assert.ok(covered(file), file);
  for (const file of ['site/index.html', 'docs/CLI.md', 'README.md', 'test/k3s-deploy.test.mjs']) assert.ok(!covered(file), file);
});
