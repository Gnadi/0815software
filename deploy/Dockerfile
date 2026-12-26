# Shared image template for every Platform Service.
# Build (from the repository root) with:
#   docker build -f deploy/Dockerfile --build-arg SERVICE=ps-01-identity -t ps-01 .
# docker-compose.yml passes SERVICE per service.

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

# The base image is rebuilt less often than Alpine publishes fixes: without
# this, a patched CVE in busybox or openssl stays in every image, and the scan
# (stack.yml, images.yml) stops each pull request and release until upstream
# rebuilds.
RUN apk upgrade --no-cache

ARG SERVICE
WORKDIR /app

# PS-13 drives a real browser: the distribution's Chromium (kept current by
# the image's own updates, not by a pinned download) and fonts for the pages.
RUN if [ "$SERVICE" = "ps-13-browser" ]; then apk add --no-cache chromium nss freetype harfbuzz ttf-freefont font-noto; fi

COPY platform/${SERVICE}/package.json platform/${SERVICE}/package-lock.json ./
# better-sqlite3 ships a prebuilt binary for Alpine (linuxmusl), but npm still
# runs its binding.gyp through node-gyp, which needs Python and make even when
# the gyp file builds nothing. No compiler: with the prebuild present there is
# nothing to compile. Removed in the same layer, so the image does not keep them.
RUN apk add --no-cache --virtual .gyp python3 make \
 && npm ci --no-audit --no-fund \
 && apk del .gyp

COPY platform/${SERVICE}/ ./
RUN npm run build && npm prune --omit=dev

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
# Databases (and backups) live on the mounted volume.
ENV DATABASE_PATH=/data/data.db
ENV BACKUP_DIR=/data/backups

# SQLite sorts on disk when memory is short. The container's own disk is
# read-only (provision.mjs) and its /tmp is memory, so: beside the database.
ENV SQLITE_TMPDIR=/data

# Not root: run-as-node.mjs hands /data to `node` and then becomes that user
# (why it is not simply USER node stands there).
COPY deploy/run-as-node.mjs /run-as-node.mjs
RUN mkdir -p /data && chown node:node /data
ENTRYPOINT ["node", "/run-as-node.mjs"]

# What `npm start` runs in every package (deploy/test/backup.test.ts holds them to it).
CMD ["node", "dist/server/server/index.js"]
