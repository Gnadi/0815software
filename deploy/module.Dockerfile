# Production image template for a Business Module. Build from the repo ROOT:
#   docker build -f deploy/module.Dockerfile --build-arg MODULE=mod-04-invoice-billing -t mod-04 .
# A generated customer stack (deploy/provision.mjs) passes MODULE per module.
#
# It builds the module's web UI (Vite → dist/client) and its compiled server
# (tsc → dist/server), then runs the compiled server, which serves the built SPA
# and the API from one origin.
#
# This is the PRODUCTION counterpart of deploy/demo/module.Dockerfile. The
# differences are deliberate: the database lives on a mounted volume rather
# than tmpfs (so it survives a restart), no demo data is staged, and
# NODE_ENV=production is set — which arms every module's boot guard, so the
# container refuses to start on a default secret.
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

# Install, build the UI + server, then drop dev dependencies — and the
# clients package's own checkout: install-links put a copy into the module's
# node_modules, and what stays in /platform/clients is its build tooling (the
# TypeScript compiler, a native binary a scanner flags), 100 MB nothing runs.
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
 && npm prune --omit=dev \
 && rm -rf /platform/clients


# The running service needs node, not npm: npm, corepack and yarn come with
# the base image and carry dependencies of their own (tar, cross-spawn, …)
# that a scanner rightly flags in every image, while nothing here runs them.
# Start and backups call node directly (CMD below, deploy/backup.mjs).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
# The licences of what is in the image ask that their notices travel with it
# (deploy/lib/notices.mjs). Last, so it lists what is really left.
COPY deploy/lib/notices.mjs /tmp/notices.mjs
RUN node /tmp/notices.mjs /app /THIRD-PARTY-NOTICES.txt && rm /tmp/notices.mjs

ENV NODE_ENV=production
# The database (and anything else the module persists: documents, exports,
# uploads) lives on the mounted volume — see the generated docker-compose.yml.
ENV DATABASE_PATH=/data/data.db
# scripts/backup.mjs writes here, on the same volume; deploy/backup.mjs drives it.
ENV BACKUP_DIR=/data/backups
# SQLite sorts on disk when memory is short. The container's own disk is
# read-only (provision.mjs) and its /tmp is memory, so: beside the database.
ENV SQLITE_TMPDIR=/data

# Not root: run-as-node.mjs hands /data to `node` and then becomes that user
# (why it is not simply USER node stands there).
COPY deploy/run-as-node.mjs /run-as-node.mjs
RUN mkdir -p /data && chown node:node /data
ENTRYPOINT ["node", "/run-as-node.mjs"]
CMD ["node", "dist/server/server/index.js"]
