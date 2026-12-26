# Network: on the internet, or in the company network only

A customer stack is one Docker host with Caddy as its only door
([`DEPLOYMENT-MODEL.md`](./DEPLOYMENT-MODEL.md)). Where that door faces is a
choice made when the stack is generated, in the setup assistant (step
"Server & DNS") or with `deploy/provision.mjs`:

| | `--network public` (default) | `--network internal` |
| --- | --- | --- |
| Reached from | the internet | the company network; from elsewhere through the company's VPN |
| Ports open to the internet | 80, 443 | none |
| DNS | A records at the domain provider | records in the company's own DNS (Active Directory, router) |
| Certificate | `--tls acme` (Let's Encrypt) | `--tls files` or `--tls internal`, never `acme` |

Many small and mid-sized companies want the second: the data stays in the
building, and the IT opens nothing towards the outside. Nothing inside the
stack differs between the two — services talk to each other on the Docker
network either way. Only the edges differ: the certificate, the names and what
has to leave the network (below).

## Why there is no plain HTTP

A stack in the company network still serves HTTPS, and the generator offers no
way around it. The sessions use `Secure` cookies in production, which a
browser only sends over HTTPS, so sign-in would not hold. Installable apps,
push notifications and the phone camera (the receipt QR code in MOD-09) are
only available to a page served over HTTPS. A plain-HTTP intranet would look
like it works until someone signs in.

## Where the certificate comes from

`--tls` chooses it. `--network internal` refuses to run without one, and
refuses `acme`: Let's Encrypt checks each name from the internet, which a host
in the company network cannot answer. A name that only a network knows
(`.internal`, `.local`, `.lan`, `.home.arpa`, `.corp` …) is refused with
`acme` on either network, because no public authority signs for it.

### `--tls files`: the company's own certificate

For a company with its own certificate authority (Active Directory Certificate
Services, say) or a bought certificate. The IT puts the files into the stack
folder, before or after generating it:

- `certs/site.crt`: one certificate for every name of the stack. A wildcard
  `*.<domain>` with `<domain>` as a second name covers every module, including
  those added later. Intermediates follow it in the same file, PEM.
- `certs/site.key`: its private key, PEM, unencrypted. Caddy starts
  unattended.
- `certs/ca.crt` (optional): the company's root. With it, the assistant's
  check at the end runs over HTTPS against exactly that root.

A folder holding only `certs/` counts as empty, so the files can be in place
before the first run. Every run of the generator or the assistant checks them
(`certificateProblems` in `deploy/provision.mjs`):
- the certificate covers every name;
- the key belongs to it;
- it is valid for at least 30 more days.

A certificate that fails any of these stops the run before anything is
written. A certificate that misses one module's name would let every other
module work, and nobody would notice until that module's first user.

Renewing is the IT's job: replace both files, run the generator again (it
checks them), then `docker compose restart caddy`.

### `--tls internal`: Caddy as the company's authority

For a company without one. Caddy creates a root certificate on its first
start, valid for ten years, and signs short-lived certificates for every name
of the stack, renewing them itself. Browsers trust them once they trust the
root. The IT hands `certs/caddy-ca/root.crt` to every device once: by Group
Policy on Windows, by profile on iPhones, and so on. The stack's README gives
the steps per platform.

The authority lives in the stack folder (`certs/caddy-ca/`), not in a Docker
volume, for one reason: **it has to come back with a restore**. Every device
of the company trusts that one root, so a restored stack that started a new
authority would make every browser warn at once. `deploy/backup.mjs` puts
`certs/` into every archive, encrypted with `BACKUP_PASSPHRASE`, and a restore
onto a new host puts it back. The root's private key can sign a certificate
every company device believes, so the folder is readable by root only, and
backups run as root.

### Not yet: a DNS challenge

A company that owns its domain could have a publicly trusted certificate
without opening a port, through Let's Encrypt's DNS challenge. Caddy needs a
plugin per DNS provider for that, so it means an image of our own to build and
maintain. It is planned and not offered yet: `--tls dns:<provider>` says so
instead of failing as an unknown value.

## Binding to one address

`--bind <ip>` publishes ports 80 and 443 on that address of the host only,
typically its address in the company network. A host with a second interface
(a management network, a public address) then does not serve the stack there.

## Who reaches the services' own addresses

Every Platform Service has an address under the bare domain (`/audit`, `/banking`, …)
and asks for its own sign-in there. `--admin-from <networks>` closes them to
everybody else; what stays open, and why, is in
[deploy/README.md](../deploy/README.md#what-is-open-to-the-outside).

## Names in the company network

Every name of the stack must resolve to the host in the company's DNS:
```
<domain>
*.<domain>
```
Those two records cover every module, including those added later. The
assistant and the stack's README list them.

**Avoid `.local`.** It is also multicast DNS. Apple devices, many Linux
desktops and Android ask the local network for `.local` names instead of the
DNS server, and may not find the stack. Better choices are a name under the
company's own domain (`erp.firma.de`), which also keeps the DNS challenge open
for later, or `.internal`, reserved for private networks since 2024. The
generator accepts `.local` and says this in the README and the assistant.

## From outside the office

A stack in the company network is reached from elsewhere the way any internal
system is: through the company's VPN. That includes phones; see
[`MOBILE-PLAN.md`](./MOBILE-PLAN.md). Two-factor sign-in stays useful inside
the network too.

## Sending mail

Invitations, sign-in codes, approvals and reminders leave through PS-03, the
only service that sends mail. The generator asks how (`--mail`, assistant step
"Platform"):

| `--mail` | Goes to | Settings in `.env` |
| --- | --- | --- |
| `none` (default) | nowhere — PS-03 logs each mail instead, and the README says so | — |
| `smtp` | the company's own mail server (Exchange, Postfix, the provider's relay) | `SMTP_HOST`, `SMTP_SECURE`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_ALLOW_PLAINTEXT`, `SMTP_CA_FILE`, `MAIL_FROM` |
| `resend` | the Resend API on the internet | `RESEND_API_KEY`, `MAIL_FROM` |

In the company network `smtp` is the way that needs no internet. PS-03 speaks
SMTP itself (Node's `net` and `tls`, no library):

- **`SMTP_SECURE=starttls`** (port 587) is the default, and it is required, not
  tried: a server that does not offer STARTTLS is refused rather than sent the
  password in clear. **`tls`** is port 465. **`none`** is for an internal relay
  that takes mail from this host's address without a login, and only with
  `SMTP_ALLOW_PLAINTEXT=true` written out — a password is never sent over it.
- **A certificate from the company's own authority** is trusted with
  `SMTP_CA_FILE=/certs/ca.crt`: the root goes into the stack's `certs/mail/`
  folder as `ca.crt`, readable for everyone — the only part of `certs/` PS-03
  sees, because the private keys lie beside it. Nothing else is trusted beyond the public roots.
- **`MAIL_FROM`** is the sender the server must let this account send as. A
  channel that names its own sender keeps it, unless that is a placeholder at
  `example.com` — then `MAIL_FROM` is used, rather than a mail the server
  rejects.
- PS-03 refuses to start on a half configuration (a host without a sender, a
  user without a password), so the mistake shows in `docker compose logs ps03`.
  A recipient the server refuses for good (5xx) marks the mail dead with the
  server's reason; a deferral (4xx) or a network error is tried again.

## What leaves the network

Nothing a module needs to work calls outside the stack. What does is a feature
someone switches on — a sign-in with Microsoft, an AI vendor, push to phones —
and each generated README lists the hosts for the services that stack runs,
under "What leaves the network", so the IT opens exactly those and nothing
more. The list lives in `deploy/provision.mjs` (`EGRESS`), and
`deploy/test/egress.test.ts` holds it to the code: every `https://` host a
service's server code names must be listed, nothing listed may be absent from
the code, and no module may call an outside host on its own.

| Who | Hosts (HTTPS, 443) | When |
| --- | --- | --- |
| Caddy | `acme-v02.api.letsencrypt.org` | `--tls acme` only — never in the company network |
| Docker | the image registry (`ghcr.io`) | installing and updating from release images — none with `--offline` |
| PS-01 Identity | Google, Microsoft, GitHub sign-in hosts | sign-in with that provider, once configured |
| PS-02 Workflow | what a webhook names | webhooks an operator configures |
| PS-03 Notifications | `fcm.googleapis.com`, `updates.push.services.mozilla.com`, `web.push.apple.com`, `*.notify.windows.com` | push to phones and browsers that subscribed |
| | `api.resend.com`, `api.twilio.com` | mail through Resend, SMS through Twilio |
| | what a channel names | Slack, Teams, Discord, webhooks |
| PS-04 AI | `api.anthropic.com`, `api.openai.com`, `generativelanguage.googleapis.com`, `api.moonshot.ai` | a vendor approved and given a key |
| PS-05 Integrations | Microsoft 365, Google, GitHub, Stripe, Shopify, Brave Search; any REST, GraphQL or IMAP server a connection names | that connection |
| PS-08 Payments | `api.stripe.com` | card payments |
| PS-12 Banking | each bank's EBICS server | a bank connection |
| PS-13 Browser | the sites agents are sent to | an agent task |
| PS-14 Local models | `registry.ollama.ai` and its download hosts | the model's first download — none with `--offline` |

Two consequences for a closed network:

- **Push to phones needs those four hosts.** Without them push fails and is
  reported; sign-in, mail and everything else work. A company that wants no
  push leaves them closed.
- **Calls to the company's own systems.** PS-02, PS-03 and PS-04 refuse targets
  in private address ranges (a guard against a configured URL being turned
  against the internal network); a webhook to an internal system needs its
  host in `EGRESS_ALLOW_HOSTS` of that service. The generator puts the stack's
  own module hosts there already. The mail server is configured by the operator
  in `.env`, not by a user in the app, and is not subject to this guard.

A network that lets nothing out at all — no images, no model download — is
installed from a bundle, next section.

## Installing without internet

Some company networks let nothing out, not even to an image registry. Such a
stack is generated with **`--offline`** (assistant: "Install without
internet") and gets everything it would download as a **bundle**, packed on a
machine that has internet and carried in on a USB disk or a file share.

`--offline` needs a release (`--image-version`) — an offline host cannot build
images, `npm ci` needs the internet — and a certificate that needs none
(`--tls files` or `--tls internal`). It changes how the stack gets its images,
nothing else:

- every service in `docker-compose.yml` has `pull_policy: never`: a missing
  image stops `docker compose up` with "No such image" at once, instead of a
  pull that waits for a network that is not there;
- release images are named by tag, also when the release is pinned with
  `--image-digests`. `docker load` restores the tag, but Docker's classic image
  store forgets the registry digest, so a `…@sha256:` reference would not find
  the loaded image. The pins still decide the bytes: the bundle pulls each
  pinned image by its digest;
- `backup.sh` runs the setup image with `--pull never`;
- the README of the stack describes the bundle instead of `docker compose pull`,
  and its "What leaves the network" list has no registry and no model
  download.

**Packing** — on a machine with Docker and internet, from a checkout and a
copy of the stack folder (`docker login ghcr.io` first while the images are
private):

```sh
node deploy/bundle.mjs create --stack <stack folder>      # → <stack folder>/bundle
```

It pulls every image the compose file names — the monitoring profile's too,
so switching monitoring on later needs no internet — and the setup image the
backups run in. A pinned image is pulled by its digest and tagged, so a tag
pushed again in the registry changes nothing. With a local model
(`--local-model`) the engine itself downloads the model into a scratch volume,
the result is checked against the digest in PS-14's catalogue and packed;
scratch container and volume are removed either way. The bundle:

| File | |
| --- | --- |
| `images.tar` | every image, one `docker save` (shared layers once) |
| `model.tar` | the model's weights, with a local model only |
| `images.txt`, `bundle.json` | what is in it: references, release, digests, model |
| `SHA256SUMS` | checksums over all of the above, `sha256sum -c` format |
| `load.sh` | the loader for the offline host |
| `LICENSES.txt` | whose software the bundle carries, and where its source is ([LICENSING](./LICENSING.md)) |

**Loading** — on the offline host, which needs Docker and a shell, nothing
else:

```sh
./bundle/load.sh <stack folder>
docker compose up -d
```

`load.sh` changes nothing until every check passed: the checksums, then that
the bundle carries every image the stack's compose file names (a stack
re-provisioned with another module needs a new bundle). Then `docker load`,
a check that every image is there, and the model into the engine's volume —
through `docker compose run` of the stack's own engine service, so the volume
is the one compose manages. PS-14 finds the model installed at its pinned
digest and downloads nothing.

**Updates** come the same way: re-provision with the new `--image-version`
(`--offline --force --keep-secrets`), pack a new bundle, load it, `docker
compose up -d`. **After a restore** on a new host, load the bundle again
before `up`: the backup carries data, not images, and the model volume is not
backed up ([`BACKUP-RESTORE.md`](./BACKUP-RESTORE.md)). Keep the bundle of the
running release.

The release workflow tests exactly this path (`deploy/stack-test.mjs
--offline`): the stack's images are packed, removed from Docker, loaded back
only through `load.sh`, and the stack must come up healthy and survive a
backup and a restore.
