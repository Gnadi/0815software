# The setup assistant as an image: the one thing a customer host or an
# operator's laptop needs besides Docker. Build from the repository ROOT:
#   docker build -f deploy/setup.Dockerfile --build-arg VERSION=1.2.0 -t setup .
#
# Run (Linux/macOS — --user so the files it writes belong to you):
#   docker run --rm -it -p 127.0.0.1:8815:8815 -v "$PWD/stacks:/stacks" \
#     --user "$(id -u):$(id -g)" -e SETUP_HOST_DIR="$PWD/stacks" \
#     ghcr.io/gnadi/0815software-setup:1.2.0
# Run (Windows PowerShell):
#   docker run --rm -it -p 127.0.0.1:8815:8815 -v "${PWD}\stacks:/stacks" `
#     -e SETUP_HOST_DIR="${PWD}\stacks" ghcr.io/gnadi/0815software-setup:1.2.0
#
# What is NOT in it, on purpose: the Docker socket for the assistant (control
# of the host — it writes files and checks /api/health, and the operator runs
# the one `docker compose up -d` it shows), npm packages (it has no
# dependencies), and the module sources (the stacks it writes pull release
# images instead).
#
# The same image runs the nightly backup: `… backup run <stack dir>`, started
# by the backup.sh a stack on release images carries. That short-lived job
# does get the socket and runs as root — what the host script needed too.
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

# The base image is rebuilt less often than Alpine publishes fixes: without
# this, a patched CVE in busybox or openssl stays in every image, and the scan
# (stack.yml, images.yml) stops each pull request and release until upstream
# rebuilds.
RUN apk upgrade --no-cache

# The version the stacks it writes run, and the version shown in the page.
ARG VERSION
ENV SETUP_IN_CONTAINER=1 \
    SETUP_IMAGE_VERSION=${VERSION} \
    SETUP_STACKS_DIR=/stacks \
    NODE_ENV=production

# For the backup job only (image.mjs): the Docker CLI with Compose to reach
# the stack's containers through the socket backup.sh mounts, and sftp for
# sftp:// targets. busybox's tar packs the archive. The assistant uses none
# of it and is never given the socket.
RUN apk add --no-cache docker-cli docker-cli-compose openssh-client
# The assistant and backups need node, not npm: npm, corepack and yarn come with
# the base image and carry dependencies of their own (tar, cross-spawn, …)
# that a scanner rightly flags in every image, while nothing here runs them.
# Its entrypoint is node (deploy/image.mjs).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*

WORKDIR /app
# The same layout as the repository, so REPO_ROOT and every relative import
# resolve as they do in a checkout: the registry the generator reads, the
# catalogue copy the page explains modules with, and deploy/ itself.
COPY modules/registry.json modules/registry.mjs ./modules/
COPY src/i18n/translations.ts ./src/i18n/
COPY deploy/image.mjs deploy/setup.mjs deploy/provision.mjs deploy/images.mjs deploy/backup.mjs deploy/export-subject.mjs deploy/local-models.mjs deploy/third-party.Dockerfile ./deploy/
COPY deploy/lib ./deploy/lib
COPY deploy/setup ./deploy/setup

# The licences of what is in the image ask that their notices travel with it
# (deploy/lib/notices.mjs). Last, so it lists what is really left.
COPY deploy/lib/notices.mjs /tmp/notices.mjs
RUN node /tmp/notices.mjs /app /THIRD-PARTY-NOTICES.txt && rm /tmp/notices.mjs

RUN mkdir -p /stacks && chown node:node /stacks
# Not root: it writes customer secrets, and nothing it does needs more.
USER node
EXPOSE 8815
ENTRYPOINT ["node", "deploy/image.mjs"]
