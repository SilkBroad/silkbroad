# SilkBroad node image: the dependency-free CLI plus the libp2p peer transport and the Base payment code (viem),
# so `--pay` and `silkbroad x402` run in it.
# Build from the repository root: docker build -f deploy/k3s/Dockerfile -t silkbroad .
# The peer transport's dependencies are plain JavaScript, so npm ci runs once on the build machine and the
# result is copied into each target platform (amd64, arm64) without emulation.
FROM --platform=$BUILDPLATFORM node:22-slim AS deps
WORKDIR /app
COPY integration/peer-transport/package.json integration/peer-transport/package-lock.json integration/peer-transport/
COPY integration/testnet-payment/package.json integration/testnet-payment/package-lock.json integration/testnet-payment/
RUN cd integration/peer-transport && npm ci --omit=dev --ignore-scripts \
 && cd ../testnet-payment && npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:22-slim
WORKDIR /app
COPY --from=deps /app/integration/peer-transport/node_modules integration/peer-transport/node_modules
COPY integration/peer-transport/package.json integration/peer-transport/package-lock.json integration/peer-transport/
COPY package.json LICENSE ./
COPY src src
COPY integration/peer-transport/*.mjs integration/peer-transport/
COPY --from=deps /app/integration/testnet-payment/node_modules integration/testnet-payment/node_modules
COPY integration/testnet-payment/package.json integration/testnet-payment/*.mjs integration/testnet-payment/
USER node
ENTRYPOINT ["node", "src/cli.mjs"]
