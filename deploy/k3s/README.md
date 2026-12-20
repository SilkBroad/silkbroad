# Run a public entry point on k3s

One pod: `silkbroad serve` as an open gossip hub, plus a cloudflared sidecar that publishes it through a
Cloudflare Tunnel. No public IP, Service or Ingress is needed. The hub is optional and replaceable: anyone can run
one, and peers choose which entry points to use.

1. The image `ghcr.io/silkbroad/silkbroad-node:main` is published by CI (`.github/workflows/image.yml`) on every push to
   main; pin a `sha-<commit>` tag for repeatable deploys. While the repository is private the package is private too, so
   either add an image pull secret or build it locally and set `image: silkbroad:local` with `imagePullPolicy: IfNotPresent`:

   ```
   docker build -f deploy/k3s/Dockerfile -t silkbroad:local .
   docker save silkbroad:local | sudo k3s ctr images import -
   ```

2. Create the node key (keep it out of Git) and the tunnel token (Cloudflare dashboard: Zero Trust, Networks,
   Tunnels, create a tunnel, copy its token):

   ```
   node src/cli.mjs keygen --out node.key
   kubectl create namespace silkbroad
   kubectl -n silkbroad create secret generic silkbroad-node-key --from-file=node.key
   kubectl -n silkbroad create secret generic silkbroad-tunnel --from-literal=token=TUNNEL_TOKEN
   ```

3. In the tunnel's Public Hostnames, add two routes: `node.HOST` to `http://localhost:8080` (HTTP API) and
   `p2p.HOST` to `http://localhost:4002` (libp2p over WebSocket).

4. Replace `node.example.org` in `silkbroad.yaml` with `node.HOST`, then `kubectl apply -f deploy/k3s/silkbroad.yaml`.

5. `kubectl -n silkbroad logs deploy/silkbroad-hub -c silkbroad` prints the node `id`. Peers then gossip through
   `--gossip-peer ID@/dns4/p2p.HOST/tcp/443/wss/p2p/PEER_ID` (PEER_ID is the last part of the logged `wsRoute`) and
   reach its HTTP API with `--peer-cert=ID=public`.
   Entry points listed in `src/entry-nodes.mjs` are joined with `--gossip-peer entry`; add yours there in a PR.

`test/k3s-deploy.test.mjs` starts the manifest's exact `serve` arguments, so the file stays runnable.
