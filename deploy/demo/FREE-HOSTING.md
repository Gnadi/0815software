# Hosting the demo for free: options compared

As of December 2026. Free tiers change often, and several changed in 2026.
Check each provider's own pricing page before you rely on it.

## What the demo needs

Measured on `demo/serve.mjs` (eight apps, nine platform services, the hub):

| | |
| --- | --- |
| **RAM at runtime** | about **1 GB** across ~17 Node processes (70–80 MB each) |
| **RAM to build** | the hosted stack (`docker-compose.yml`) compiles React UIs and TypeScript servers. That needs 4–8 GB, or one app at a time on 4 GB (see HOSTING.md) |
| **Disk** | ~10 GB for images and layers |
| **Network** | public IPv4, ports 80/443, and **one hostname per app**: the hub plus `offers.`, `invoicing.`, … (wildcard DNS), because the apps sign in across subdomains |
| **Always on?** | Nice to have. The stack takes a minute or two to boot, so a host that sleeps when idle means a long first wait for each visitor |

The last two rows rule out most free "PaaS" tiers. They run **one container
with 512 MB, one port and no custom subdomains**, and they sleep after a few
minutes. The demo is 15 containers behind Caddy with a wildcard domain.

## The options

### 1. Oracle Cloud "Always Free" VM: **recommended**

- **What you get:** Arm VMs (Ampere A1), several GB of RAM, a 200 GB boot
  volume, and a public IPv4. Reports from 2026 say the A1 allowance was cut
  from 4 OCPU / 24 GB to **2 OCPU / 12 GB**. Even that is 10× what the demo
  needs at runtime, and enough to build it.
- **Fit:** `deploy/demo/setup.sh` and `docker-compose.yml` run unchanged. It is
  the "Anywhere else" path in HOSTING.md. Arm is fine: the images build from
  source, and netcup's Arm VPS is already listed as working.
- **Catches:**
  - A credit card is needed for verification.
  - Arm capacity is often "out of capacity" in popular regions. Retry, or pick
    another home region at sign-up (you cannot change it later).
  - **Idle reclamation:** an Always Free instance whose 95th-percentile CPU,
    network *and* (on A1) memory use stay under 20% for 7 days can be stopped
    after an email warning. A quiet demo can trip that. Upgrading the account
    to Pay-As-You-Go reportedly exempts it while the resources stay free; check
    this, and set a budget alert at €0.
  - Accounts left unused for a long time, and 2026 reports of sudden bans:
    keep the setup reproducible (it is: `setup.sh`), so a lost VM costs you
    20 minutes.
- **Domain:** see "Domain" below.

### 2. A computer you already own + Cloudflare Tunnel

- **What you get:** any always-on machine with 4 GB+ RAM (an old laptop, a
  Raspberry Pi 4/5 with 8 GB, a NAS that runs Docker) runs the compose stack.
  `cloudflared` publishes it without opening ports on your router, and TLS
  terminates at Cloudflare.
- **Fit:** works, with one change. Caddy no longer has to obtain certificates,
  because the tunnel delivers plain HTTP to it. A named tunnel supports a
  wildcard hostname (`*.demo.example.com`).
- **Catches:** you pay for electricity, and you need a domain whose DNS is on
  Cloudflare (about €10/year; a tunnel on the free `trycloudflare.com` quick
  tunnels has no wildcard and changes its address on each start). Cloudflare
  says free tunnels are meant for testing and development. A low-traffic demo
  is well within that spirit, but it is not a guarantee. Your home connection
  is the uptime.

### 3. GitHub Codespaces: let visitors start it themselves, in the browser

- **What you get:** every personal GitHub account has **120 core-hours a
  month** free (60 hours on a 2-core machine). A `.devcontainer` plus an "Open
  in Codespaces" button would give each visitor their own copy of the demo,
  running on *their* quota, with nothing to install.
- **Fit:** closest to "start it yourself", but more convenient. It costs you
  nothing, because visitors use their own hours. It is not hosting: every
  visitor needs a GitHub account and waits for the build.
- **Catches:** the hub links to `http://localhost:44xx`. In a browser
  codespace, forwarded ports become `https://<name>-44xx.app.github.dev`
  instead, and the SSO cookies span those hosts differently than they span
  localhost. Expect work in `serve.mjs` (hub links from the forwarded
  hostnames, cookie settings) before it runs cleanly. Not tested.

### 4. Google Cloud free e2-micro: **too small**

One always-free e2-micro VM in a few US regions, with **1 GB RAM** and a free
external IP. The demo's runtime alone needs about that, and the build needs
far more. With swap and images built elsewhere (for example by GitHub Actions
into GHCR) it might just run, but slowly and on the edge. Not recommended.

### 5. Free PaaS tiers (Render, Koyeb, Railway, Fly.io, Hugging Face): **do not fit**

| Provider | Free tier (2026) | Why it does not fit |
| --- | --- | --- |
| Render | 512 MB, 0.1 CPU, sleeps after 15 min | one service per instance; 15 needed |
| Koyeb | 512 MB, 0.1 vCPU, scales to zero; card with a hold | same |
| Railway | $5 one-time + $1/month credit, ~0.5 GB/service | credit runs out within days for 15 services |
| Fly.io | free allowance removed for new accounts in 2024; a small new free plan was reported in Nov 2026 (unconfirmed) | credits, not a free always-on stack |
| Hugging Face Spaces | docs list 2 vCPU / 16 GB "CPU basic" free with sleep after 48 h, but 2026 reports say free Docker Spaces now need PRO | one port, no subdomains; terms unclear |

Each of these could only work if the whole demo were rebuilt into **one
container on one port with path-based routing** (`/offers/…` instead of
`offers.…`). The apps' UIs and session cookies assume their own origin, so
that is real work in every module and the reason this repository uses
subdomains in the first place.

## Domain

`setup.sh` needs a domain with a wildcard record for Caddy's certificates:

- **Your own domain:** about €10/year. The only reliable choice, and needed
  for option 2 anyway.
- **Free: `sslip.io` / `nip.io`:** they encode the IP in the name, so they
  need no DNS of your own, and subdomains work
  (`offers.demo.203-0-113-7.sslip.io`). Set
  `DEMO_DOMAIN=demo.203-0-113-7.sslip.io`. Let's Encrypt rate limits are
  shared among everyone using those names, so the first certificate request
  can fail. Fine for trying it out, not for a link you put on the website.

## Recommendation

1. **Oracle Cloud Always Free (Arm VM) + your own domain + `setup.sh`.** This
   costs €0 for hosting and ~€10/year for the domain. HOSTING.md applies as
   written ("Anywhere else"). Then set `PUBLIC_DEMO_URL` on Vercel, and the
   /demo page switches from "run it yourself" to "launch the live demo".
2. While there is no host, the /demo page already tells visitors how to run it
   locally (`npm run setup && npm run demo`). Codespaces (option 3) would be
   the next step to make that one click, without any hosting.

Note: the hosted stack (`docker-compose.yml`) serves four apps (Offers,
Invoicing, Support, Documents). The local demo serves eight, adding Mosaic,
Workspace, CRM and Time. Bringing the compose file up to the local selection
(`demo/selection.mjs`) is worth doing before going live.
