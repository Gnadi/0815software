# Not built. The images of other publishers a customer's stack runs, each by
# version and digest: deploy/images.mjs reads them from here, so that Dependabot
# — which reads Dockerfiles, not provision.mjs — raises them, and the weekly
# scan (.github/workflows/security.yml) looks at the same bytes customers run.
# Caddy is the only door to the outside; a version nobody watches stays open.
FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
FROM curlimages/curl:8.24.0@sha256:7e4453d5b75226300a567e6b7b865d8c0da503d1550bbf5cd57849d69c8d9d4c
# 3.13 is Prometheus' long-term release: fixes without a new minor every six weeks.
FROM prom/prometheus:v3.13.7@sha256:51c6c8c4b7866c76507995b1a16559e32ea8e96a75f77aba60d681ff40a973b9
FROM prom/alertmanager:v0.35.1@sha256:4e3d029e69c7f61dd53a2b31a3dc427a2b81736cffca185c0854075e07969e36
FROM prom/blackbox-exporter:v0.30.0@sha256:a4b19cef2800d1ab47dd77f7feb9cd9295d45419b0354339f45c912358b5286e
FROM prom/node-exporter:v1.13.1@sha256:7296504d4ada44b7d7ab4431e27e9f9900d8488f8d55842f4b12ae2704e16dfe
