# Backup and restore

How a customer stack's data survives losing the machine it runs on: what is
safe without doing anything, what the nightly backup does, how an
administrator says where backups go, and how to get everything back onto a new
host. Tooling: [`deploy/backup.mjs`](../deploy/backup.mjs) (`backup.sh` is its
cron entry point). Tests: `deploy/test/backup-offsite.test.ts`,
`deploy/test/backup.test.ts`, and the per-package `backup-restore` suites.

## What survives what

| Event | Data | Why |
| --- | --- | --- |
| Shutdown, reboot, `docker compose down`/`up` | **safe** | Every service and module writes to a SQLite file on its own Docker volume (`/data/data.db`). Nothing lives only in memory; containers restart by themselves (`restart: unless-stopped`). |
| Power cut or crash mid-operation | **safe up to the last completed save** | SQLite in WAL mode commits atomically: a transaction is either fully on disk or not at all, and the database is never left half-written. Every package runs with `synchronous = FULL`: a save is confirmed once it is on the disk, not when the system gets round to it. The one request in flight at that instant may be lost and has to be repeated. |
| A bad update, an operator mistake | **last snapshot** | The last `BACKUP_KEEP_LOCAL` snapshots stay on each volume, so you can roll back without fetching anything. |
| The disk or the whole machine dies, theft, fire | **last archive that left the host** | Only what is on a target in `BACKUP_TARGETS` survives this. **Without a target, nothing does.** |
| Ransomware on the host | **depends on the target** | Something with root on the host can reach every target the host can write to. See [Making a target tamper-proof](#making-a-target-tamper-proof). |

The recovery point is the last run: with the nightly default, up to one
working day. The job is online-consistent and can run during business hours,
so a customer who cannot lose a day runs it more often (e.g. `0 */4 * * *`).

## What a run does

0. The containers that must be in the backup come from `manifest.json` (every
   service and module of the stack). One that is stopped, restarting or does
   not answer makes the run a failure — it is never skipped as "no data".
1. Every running container that ships `scripts/backup.mjs` snapshots its
   database (better-sqlite3's online backup API — never a file copy of a live
   database) and its files folders (MOD-01 documents, MOD-08 exports, MOD-09
   storage) into `/data/backups/run-<stamp>/` on its own volume. The containers
   are asked, not listed, so a stack cannot outgrow the script. The model
   engine of PS-14 (`ps14-engine`, only with `--local-model`) is not among
   them: its volume holds model weights — gigabytes, downloaded again after a
   loss and checked against their pinned digest (offline: loaded again from
   the bundle, `load.sh`, docs/NETWORK.md) — and nothing of the business. PS-14's own database (who installed what, the call log) is
   backed up like every service's.
   Each is asked first how big its snapshot will be and how much room its
   volume has. Without room for it and 64 MiB more, that service is not
   snapshotted and the run fails and says so: filling the disk would stop the
   live databases on it. The same goes for the copy on the host
   (`BACKUP_WORK_DIR`), where the snapshot in the container is kept.
2. Older `run-*` folders beyond `BACKUP_KEEP_LOCAL` are deleted, after a
   failed snapshot too (with its half-written folder): a full volume is the
   usual reason for one.
3. The snapshots, plus the stack's `.env`, `docker-compose.yml`, `Caddyfile`,
   `manifest.json` and monitoring config, are packed into **one** archive:
   `0815-<customer>-<YYYYMMDDTHHMMSSZ>.bak`. The `.env` is included because a
   restored database is useless without its secrets (`SESSION_SECRET`s,
   PS-12's `EBICS_KEY_SECRET`).
4. The archive is encrypted — AES-256-GCM, key from scrypt over
   `BACKUP_PASSPHRASE`, the header authenticated too — and copied to every
   target. Each target then applies retention.
5. A failure is POSTed to `BACKUP_ALERT_URL`, a success pings
   `BACKUP_HEARTBEAT_URL`; the outcome goes to `backup-status.json`. A mistake
   in `backup.env` counts as a failed run and is alerted the same way.

The run exits non-zero unless every container was snapshotted **and** every
target holds the archive. Half a backup still gets uploaded, but it is
reported as the failure it is.

`backup.env` is never put into an archive: it holds the passphrase that opens
the archive and the credentials of the targets.

## Configuring where backups go

Everything is in `backup.env`, in the stack directory beside `.env`.
`provision.mjs` writes it with a fresh passphrase and no target; a
re-provision never overwrites it.

```sh
node <repo>/deploy/backup.mjs setup /opt/customers/xy   # asks, writes backup.env, tests it
node <repo>/deploy/backup.mjs check /opt/customers/xy   # re-test at any time; --test-alert sends one
```

`setup` asks which kind of target, writes the file, and runs `check`; run it
again to add a second target. Editing `backup.env` by hand is just as good —
every setting is explained in the file. An unknown key (a typo), a short
passphrase or a retention value that is not a number stops the run with a
message instead of being ignored.

### The three kinds of target

```sh
BACKUP_TARGETS=/mnt/nas/0815-backups sftp://backup@nas.local/backups/0815 s3://my-bucket/blaustern
```

**A mounted folder** (`/mnt/nas/0815-backups`): a NAS share over SMB or NFS,
or a USB disk. Mount it on the host, e.g. in `/etc/fstab`:

```
# SMB (Synology, QNAP, Windows): credentials file is chmod 600, holds username= / password=
//nas.local/backup  /mnt/nas  cifs  credentials=/root/.nas-credentials,uid=0,gid=0,_netdev,nofail  0 0
# NFS
nas.local:/volume1/backup  /mnt/nas  nfs  _netdev,nofail  0 0
```

Create the folder on the share yourself. The tool will not create it: with
the mount missing, `/mnt/nas` is an empty folder on the system disk, and
creating a folder there would quietly put every backup on the disk it is meant
to protect against. For the same reason a folder on the same disk as the stack
is refused unless `BACKUP_ALLOW_SAME_DISK=yes`.

**SFTP** (`sftp://user@host[:port]/path`): a NAS or a server reachable over
SSH. Only SFTP is used, never a shell, so a transfer-only account is enough.
It runs in batch mode — no password prompts — so log in with a key, as the user
the job runs as (root, with a stack on release images):

```sh
ssh-keygen -t ed25519 -f /root/.ssh/0815-backup -N ''          # once, on the host
# install /root/.ssh/0815-backup.pub for the backup account on the NAS
# (Synology: enable SSH + "user home"; put it in ~backup/.ssh/authorized_keys)
ssh-keyscan nas.local >> /root/.ssh/known_hosts                # then compare the fingerprint with the NAS
echo 'BACKUP_SFTP_IDENTITY=/root/.ssh/0815-backup' >> backup.env
```

An unknown host key is refused rather than accepted silently; `check` says
which command adds it. `backup.sh` of a stack on release images shows the job
this host's `~/.ssh/known_hosts` and the key file, both read-only; a file
elsewhere goes into `BACKUP_SFTP_KNOWN_HOSTS`.

**S3-compatible storage** (`s3://bucket/prefix`): AWS, Hetzner Object
Storage, IONOS, Wasabi, Backblaze B2, or MinIO on your own NAS. Set
`BACKUP_S3_ENDPOINT` (empty means AWS), `BACKUP_S3_REGION`,
`BACKUP_S3_ACCESS_KEY_ID` and `BACKUP_S3_SECRET_ACCESS_KEY`. Give the key
access to that one bucket only. A single archive can be at most 5 GiB here (one
S3 PUT); the run refuses larger ones up front rather than failing half-way.

**Recommendation — two targets, one of them elsewhere** (3-2-1: three copies,
two media, one off-site): the NAS in the office for fast restores, plus a
bucket or server in another building for fire, theft and flooding.

### The passphrase

`BACKUP_PASSPHRASE` (at least 16 characters; `provision.mjs` and `setup`
generate 48/32 random characters) encrypts every archive. **Store a copy
outside this host now** — a password manager, a sealed envelope in the safe.
It is the one thing a restore cannot do without: an archive without it cannot
be opened, by anyone. You can keep it out of `backup.env` with
`BACKUP_PASSPHRASE_FILE=/root/.0815-backup-passphrase`.

Changing it is safe for new archives; the old ones still need the old one.
Keep both until the old archives have aged out of retention.

### Retention

On each target the archives kept are, counting back from the newest: the
newest of each of the last `BACKUP_KEEP_DAILY` days (default 7), of the last
`BACKUP_KEEP_WEEKLY` ISO weeks (4) and of the last `BACKUP_KEEP_MONTHLY`
months (12). Days are counted over the archives that exist, so a host that
was off for two weeks keeps its last good dailies. The newest archive is
never deleted, and nothing on a target that is not named like this stack's
archives is ever touched — a NAS share can be shared with other things.

### Being told

- `BACKUP_ALERT_URL` — a JSON POST when a run fails (`{ text, message, stack,
  host, status, errors, at }`), which Slack/Mattermost incoming webhooks and
  n8n understand. A failed `verify` exits non-zero and logs, but sends nothing.
- **The administrators' phones** — when the stack runs PS-03, a failed run is
  also sent as an ops event to the recipients set under Account →
  Administration (push, or mail when no device takes it). Best-effort: PS-03
  being down is a likely reason for the failure in the first place.
- `BACKUP_HEARTBEAT_URL` — fetched after every success. Point it at a
  healthchecks.io check or an Uptime Kuma push monitor with a 26-hour period.
  This is the only way to hear about a backup that **never ran**: the host was
  off, cron was removed, the disk was full before the job started.

## Scheduling

A stack on release images (`--image-version`) carries its own `backup.sh`
and needs **only Docker** on the host: the script runs `backup.mjs` from the
release's `setup` image as a short job, with the Docker socket (it snapshots
each container through `docker compose exec`, as the host script does), the
stack folder at its own path, and every folder target and key file named in
`backup.env` mounted with `--mount` — which refuses a missing source, so an
unmounted NAS fails the run instead of filling the system disk. Its commands
are the ones below (`./backup.sh setup|check|run|verify|list|restore`):

```
# sudo crontab -e
0 2 * * *  /opt/customers/xy/backup.sh run    >> /opt/customers/xy/backup.log 2>&1
0 5 * * 0  /opt/customers/xy/backup.sh verify >> /opt/customers/xy/backup.log 2>&1
```

A stack built from the checkout runs the repository's script:

```
# crontab -e on the host
0 2 * * *  /opt/platform/deploy/backup.sh /opt/customers/xy >> /opt/customers/xy/backup.log 2>&1
0 5 * * 0  node /opt/platform/deploy/backup.mjs verify /opt/customers/xy >> /opt/customers/xy/backup.log 2>&1
```

`verify` is the weekly restore drill: on every target it fetches the newest
archive, decrypts it, checks that every service and module of the stack and
the `.env` are in it, runs SQLite's `integrity_check` on every database, and fails when the newest is more than 36 hours old.

Host requirements, for a stack built from the checkout: Docker with the
compose plugin, Node 22.13 or newer, `tar`, and the `sftp` client for sftp:// targets (the
setup image brings all of these for `backup.sh`). Nothing is installed from npm. The working
folder (`.backup-work` in the stack directory, or `BACKUP_WORK_DIR`) needs
room for about twice the size of all data. Every run makes a folder of its own
in it and deletes only that. While a run or an applied restore works, a
`.backup.lock` in the stack directory keeps a second one from starting; the
lock of a killed run expires after five minutes.

## Restoring

```sh
node <repo>/deploy/backup.mjs list    /opt/customers/xy
node <repo>/deploy/backup.mjs restore /opt/customers/xy [--archive NAME] [--from TARGET]
node <repo>/deploy/backup.mjs restore /opt/customers/xy --archive NAME --apply --yes
```

Without `--apply`, `restore` only fetches, decrypts and unpacks the archive
into `<stack>/restore-<stamp>/` and changes nothing that is running. With
`--apply --yes` it then checks every database of the archive while the stack
still runs, stops it, writes every service's snapshot into its volume (moving
the present database with its `-wal`/`-shm` aside — a stale WAL next to a
restored database would be replayed into it), puts the files folders back, and
starts the stack; pending schema migrations apply on boot.

**It is all or nothing.** The present data stays on the volume as
`*.before-restore` until every service has been written. Fails one of them — a
missing image, a full volume — all go back to what they had and the stack runs
again as before. A new host has nothing to go back to: there the stack stays
stopped, and the message names every service. Each volume needs room for the
archive's data beside its own; without it the restore stops before it changes
anything.

### What the archive does not know

The archive is from last night, and the world went on until the crash. Three
things left the house since and are in none of the restored databases. Do this
**before anybody works in the stack** — `restore` says so at the end, too:

1. **Number ranges.** Invoices, credit notes, offers and orders sent since the
   archive carry numbers the stack would now give out again. Find the last one
   sent (sent mail, the customers, the bank) and move the range past it. With
   PS-10, once per range, `used_through` being the last number sent — the call
   itself takes the next one, so write down what became of it:

   ```sh
   curl -X POST https://<platform domain>/number/api/next -H "Authorization: Bearer <admin token>" \
     -H 'Content-Type: application/json' -d '{"scope":"invoice","used_through":123,"key":"restore-2026-12-24"}'
   ```

   (`<admin token>` is the answer of `POST /number/api/login` with
   `PS10_ADMIN_PASSWORD` from `.env`.) Without PS-10 a module numbers from its own
   documents: enter the missing ones first, in their old order.
2. **Payments.** A payment run handed to the bank since the archive is open
   again, and would be paid twice if it were sent again. Compare the open runs
   with the bank statement first, and mark as paid what the bank has.
3. **Documents.** Enter the invoices, orders and receipts of the missing hours
   again, with the numbers and dates they were sent with. They exist outside: a
   customer or the tax office holds them.

The services are also not from one instant: they are snapshotted one after the
other, a few seconds to minutes apart. A document that crossed from one to
another in that time can be in the first and not in the second.

### Erasures

An archive from before an erasure brings the person back. So keep a file
`erasures.txt` in the stack folder — outside the databases, which are what a
restore overwrites — and add a line whenever somebody is erased:

```
2026-12-24 ada@example.com — PS-01, PS-11, MOD-07 (orders 2026-0012, 2026-0019)
```

After `--apply`, `restore` prints the lines from the archive's day on: erase
those people again before the stack is used. The file is in every archive; a
line written after the last backup is lost with the host, so note an erasure
where you keep the passphrase, too, if the host itself could go. A line can go
once the oldest archive is younger than it (twelve months with the default
retention) — until then it is the one place that still names the person, and
needed to keep the promise made to them.

### After a bad update (same host)

1. `restore <stack> --archive <the one from before the update>` and look at
   what it unpacked.
2. `restore <stack> --archive <same> --apply --yes`.
3. Check `/api/health` of the modules, then delete the `restore-*` folder.

Your current `.env` and compose file are kept; the archived copies are in
`restore-<stamp>/stack/` if you need to compare.

For an even quicker rollback without any target, the last snapshots are still
on each volume under `/data/backups/run-*`: stop the container, copy the
`backup-*.db` over `/data/data.db` (deleting `data.db-wal` and `data.db-shm`),
start it — it takes the file over as its own.

### After losing the host

1. New machine: install Docker, Node 22.13 or newer and `tar`; clone this repository to the
   same path as before (the compose file's build contexts point there — if it
   has to be elsewhere, fix the `context:` lines after step 3).
2. Recreate the stack folder with just `backup.env`: the target and the
   passphrase from the password manager (plus the target's credentials). Put
   `manifest.json` from any copy there too, or name the folder after the
   customer, so archive names match. Mount the NAS / install the SFTP key as
   before.
3. `node deploy/backup.mjs restore <stack>` — puts `.env`, `docker-compose.yml`,
   `Caddyfile`, `manifest.json` back and unpacks the data.
4. `node deploy/backup.mjs restore <stack> --apply --yes` — builds/creates the
   containers and volumes, writes the data in, starts everything.
5. Point DNS at the new host; Caddy fetches new certificates by itself.
6. Run `check` and `verify`, and put the cron lines back.

`deploy/test/backup-offsite.test.ts` plays exactly this out: back up, delete
every volume, restore into an empty folder, compare the data.

## Making a target tamper-proof

Anything with root on the host can do what the backup job can — including
deleting archives on a writable target. Against ransomware, make at least one
target keep history the host cannot erase:

- **NAS snapshots**: Synology/QNAP Btrfs snapshots of the backup share
  (immutable snapshots where the NAS supports them), taken by the NAS itself.
- **S3 with versioning + Object Lock** (or a provider's immutability
  setting): a delete from the host only adds a delete marker; the locked
  versions stay for the lock period. Retention still runs and keeps the
  bucket tidy; the lock is what saves you.
- **A pull instead of a push**: a second machine fetching from the NAS with
  credentials the host never sees.

## Out of scope

- **High availability.** One host, SQLite, single writer. A dead host means
  downtime until the restore above is done; there is no hot standby.
- **Continuous backup.** Recovery point = the last run. WAL streaming (e.g.
  Litestream) would close that, at the cost of a new dependency.
- **Multipart S3 uploads.** Archives above 5 GiB need a mounted-folder or
  SFTP target.
- **Push to anything but PS-03** (ntfy, Teams cards). Failures reach a JSON
  webhook and, when the stack runs PS-03, the ops recipients' phones; anything
  else is wired up on the receiving side.
- **Backing up `backup.env`.** It cannot be inside the archives it opens; it
  belongs in the password manager.
