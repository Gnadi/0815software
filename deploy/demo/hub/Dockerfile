# The demo hub page. Build from the repository ROOT:
#   docker build -f deploy/demo/hub/Dockerfile -t demo-hub .
# The root context is required because the hub derives its card grid from
# modules/registry.json (via modules/registry.mjs) rather than duplicating it.
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

# The base image is rebuilt less often than Alpine publishes fixes: without
# this, a patched CVE in busybox or openssl stays in every image, and the scan
# (stack.yml, images.yml) stops each pull request and release until upstream
# rebuilds.
RUN apk upgrade --no-cache
WORKDIR /app
COPY modules/registry.json modules/registry.mjs /app/modules/
COPY deploy/demo/hub/server.mjs /app/deploy/demo/hub/
ENV PORT=8080
CMD ["node", "deploy/demo/hub/server.mjs"]
