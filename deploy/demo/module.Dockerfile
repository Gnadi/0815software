# Image template for a demo business app (module). Build from the repo ROOT:
#   docker build -f deploy/demo/module.Dockerfile --build-arg MODULE=mod-04-invoice-billing -t demo-invoicing .
# docker-compose.yml passes MODULE per app.
#
# It builds the module's web UI (Vite → dist/client) and its compiled server
# (tsc → dist/server), then runs the compiled server — which serves the built
# SPA and the API from one origin, exactly as `demo/serve.mjs` does locally.
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

# The base image is rebuilt less often than Alpine publishes fixes: without
# this, a patched CVE in busybox or openssl stays in every image, and the scan
# (stack.yml, images.yml) stops each pull request and release until upstream
# rebuilds.
RUN apk upgrade --no-cache

ARG MODULE
WORKDIR /app

# Every module depends on @0815software/platform-clients through a file: link
# (install-links). From /app that link resolves to /platform/clients, so the
# clients package must sit there — already built — before the module installs.
COPY platform/clients /platform/clients
RUN cd /platform/clients && npm ci --no-audit --no-fund && npm run build

# Install, build the UI + server, then drop dev dependencies.
# better-sqlite3 ships a prebuilt binary for Alpine (linuxmusl), but npm still
# runs its binding.gyp through node-gyp, which needs Python and make even when
# the gyp file builds nothing. No compiler: with the prebuild present there is
# nothing to compile. Removed in the same layer, so the image does not keep them.
COPY modules/${MODULE}/ ./
RUN apk add --no-cache --virtual .gyp python3 make \
 && npm ci --no-audit --no-fund \
 && apk del .gyp \
 && npx vite build \
 && npx tsc -p tsconfig.server.json \
 && npm prune --omit=dev

# Demo databases are ephemeral (compose mounts /data as tmpfs), so a restart
# resets the whole demo to its freshly-seeded state.
ENV NODE_ENV=production
ENV DATABASE_PATH=/data/data.db

# Not root: run-as-node.mjs hands /data to `node` and then becomes that user
# (why it is not simply USER node stands there).
COPY deploy/run-as-node.mjs /run-as-node.mjs
RUN mkdir -p /data && chown node:node /data
ENTRYPOINT ["node", "/run-as-node.mjs"]
CMD ["node", "dist/server/server/index.js"]
