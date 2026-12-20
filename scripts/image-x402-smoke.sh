#!/usr/bin/env bash
# Checks that a node image runs `silkbroad x402`: it sells examples/connectors/word_count.py (run on the host over the
# connector HTTP transport) and must answer an unpaid call with 402 and x402 payment requirements. No chain, no network.
# Usage: scripts/image-x402-smoke.sh IMAGE
set -euo pipefail
image=${1:?usage: $0 IMAGE}
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
cleanup() { docker rm -f silkbroad-x402-smoke >/dev/null 2>&1 || true; kill "${conn:-}" 2>/dev/null || true; rm -rf "$work"; }
trap cleanup EXIT
python3 "$root/examples/connectors/word_count.py" --http 18411 & conn=$!
node -e "process.stdout.write('0x' + require('node:crypto').randomBytes(32).toString('hex') + '\n')" > "$work/seller.evmkey"
chmod -R a+rwX "$work"
docker run -d --name silkbroad-x402-smoke --network host -v "$work:/w" "$image" x402 --offer 2 \
  --connector-url http://127.0.0.1:18411 --pay base-sepolia --pay-token 0x4ed1ff679e295d36aF42a40087878bCE203062AC \
  --pay-wallet /w/seller.evmkey --pay-journal /w/journal.sqlite --bind 127.0.0.1:18412 >/dev/null
for _ in $(seq 1 30); do
  code=$(curl -s -o "$work/body" -D "$work/headers" -w '%{http_code}' -X POST -H 'content-type: application/json' \
    --data '{"text":"one two"}' http://127.0.0.1:18412/text/word-count-v1 || true)
  [ "$code" != 000 ] && break
  sleep 1
done
if [ "$code" != 402 ] || ! grep -qi '^payment-required:' "$work/headers"; then
  echo "expected 402 with PAYMENT-REQUIRED, got $code" >&2
  docker logs silkbroad-x402-smoke >&2 || true
  exit 1
fi
echo "x402 smoke ok: unpaid call answered 402 with payment requirements"
