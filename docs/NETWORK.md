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
