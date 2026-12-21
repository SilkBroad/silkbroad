# SilkBroad site image: the static landing page and docs (site/build.mjs) served by unprivileged nginx on 8080.
# Build from the repository root (the docs are rendered from the repository's Markdown):
#   docker build -f site/Dockerfile -t silkbroad-site .
# It also bundles the CLI into one downloadable file, /silkbroad.mjs (site/bundle-cli.mjs).
# The build runs once on the build machine; the result is plain files, copied into each target platform.
FROM --platform=$BUILDPLATFORM node:22-slim AS build
WORKDIR /repo
COPY . .
# The commit this image is built from, served at /build.txt (indexnow.mjs waits for it before submitting).
ARG SITE_BUILD=dev
RUN cd integration/testnet-payment && npm ci --ignore-scripts \
 && cd ../../site && npm ci --ignore-scripts && npm run build && npm run bundle && echo "$SITE_BUILD" > _site/build.txt

FROM nginxinc/nginx-unprivileged:1.27-alpine
COPY site/nginx-main.conf /etc/nginx/nginx.conf
COPY site/nginx.conf /etc/nginx/conf.d/default.conf
COPY site/visits.js /etc/nginx/njs/visits.js
COPY --from=build /repo/site/_site /usr/share/nginx/html
EXPOSE 8080
