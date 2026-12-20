# SilkBroad site image: the static landing page and docs (site/build.mjs) served by unprivileged nginx on 8080.
# Build from the repository root (the docs are rendered from the repository's Markdown):
#   docker build -f site/Dockerfile -t silkbroad-site .
# The build runs once on the build machine; the result is plain files, copied into each target platform.
FROM --platform=$BUILDPLATFORM node:22-slim AS build
WORKDIR /repo
COPY . .
RUN cd site && npm ci --ignore-scripts && npm run build

FROM nginxinc/nginx-unprivileged:1.27-alpine
COPY site/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/site/_site /usr/share/nginx/html
EXPOSE 8080
