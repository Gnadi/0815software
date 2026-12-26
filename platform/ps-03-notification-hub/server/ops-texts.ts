import { msg } from '../shared/i18n.js';

/**
 * What the stack reports about itself through `server/ops.ts`: the rules
 * deploy/provision.mjs writes for Prometheus and the titles of
 * deploy/backup.mjs. They arrive in English — the operator's own alert mail
 * keeps them so — and are recognised here for the administrators' phones.
 * `deploy/test/company-language.test.ts` fails when a rule says something else.
 */
export const OPS_TEXTS = [
  msg('{instance} is not answering Prometheus'),
  msg('The container is down, or its port is unreachable from the monitoring network.'),
  msg('{instance} is not ready'),
  msg('/api/ready did not answer 200. A module or service is down, or its schema migrations have not finished.'),
  msg('{service} is returning 5xx'),
  msg('Requests have been failing for ten minutes. Check the container\'s logs — every request is logged as one JSON line with a request id.'),
  msg('{instance} is not reachable through Caddy'),
  msg('The containers may well be healthy: Caddy is down, or it has no certificate for this name. Check the caddy container\'s logs.'),
  msg('The certificate of {instance} is about to expire'),
  msg('Every browser refuses the stack once it has. Caddy should have renewed it long ago: check `docker compose logs caddy`, that port 80 and 443 are reachable from the internet, and the DNS records.'),
  msg('Less than 15 % free on {mountpoint}'),
  msg('When it is full, no database of the stack can write any more and the backup fails with it. Look at old images (docker image prune) and restore-* folders first.'),
  msg('Less than 5 % free on {mountpoint}'),
  msg('The databases stop writing when it is full. Make room now.'),
  msg('No successful backup for more than 36 hours'),
  msg('The nightly run failed or did not run at all. Check backup-status.json and backup.log in the stack folder, and the cron line.'),
  msg('This stack has never been backed up'),
  msg('Set a target (README.md, Backups) and the nightly cron line. Until then a broken disk takes everything with it.'),
  msg('PS-07 audit chain does not verify'),
  msg('The hash chain over the audit log is broken: an event was altered or removed, or the database is damaged. Check GET /api/verify and the last backup.'),
  msg('PS-01 is throttling many accounts at once'),
  msg('More than five accounts are past the failed-login backoff at the same time. One account is somebody mistyping; a dozen together is a password spray, which the per-IP rate limit cannot see because the guesses come from many addresses. Check GET /api/export for the addresses involved and the auth_events trail.'),
  msg('PS-03 has messages queued but not sending'),
  msg('Messages have been waiting a quarter of an hour. The ticker drives sending, so this usually means the ticker container is gone — mail is silently not going out.'),
  msg('PS-03 gave up on a message'),
  msg('A message exhausted its retries. Someone did not get their invoice or notification.'),
  msg('PS-02 webhook deliveries are not being dispatched'),
  msg('Deliveries are due and not going out — the ticker is the usual cause.'),
  msg('PS-02 gave up on a webhook delivery'),
  msg('A subscription exhausted its retries, or its target was refused by the egress policy. Check last_error on GET /api/deliveries.'),
  msg('PS-08 has payments stuck in processing'),
  msg('PS-08 has not been able to ask the payment provider about open payments: check `docker compose logs ps08`, the Stripe key and the way out to api.stripe.com. On the mock provider it means the ticker is gone.'),
  msg('PS-12 has payments whose outcome is UNKNOWN'),
  msg('The conversation with the bank broke after the file may have reached it. Nobody knows whether the money moved, and only a human asking the bank can settle it — check GET /api/orders and the stored exchange for each.'),
  msg('PS-12 audit chain does not hold'),
  msg('The hash chain over this service\'s own payment history no longer verifies. Note the gauge runs the LINKS-ONLY pass, so this fired without even re-reading the records: run GET /api/audit/chain for the full verdict.'),
  msg('PS-13 has had every browser busy for half an hour'),
  msg('Agent runs that want a browser are being refused (429) until one closes. Either runs are waiting long on their people, or BROWSER_MAX_SESSIONS is too low for this stack — re-provision with a higher --browsers only if the host has the memory (about 400 MB per browser, docs/SERVER-SIZING.md).'),
  msg('PS-14 is refusing calls: its queue has been full for ten minutes'),
  msg('Every waiting place is taken, so new AI calls get 429 and PS-04 falls back to the next model of the class, if there is one. The server computes answers more slowly than they are asked for: move background work (agent schedules) to the night, pick a smaller model, or give the engine a GPU (docs/LOCAL-AI.md).'),
  msg('People have been waiting on PS-14 for a quarter of an hour'),
  msg('Calls a person waits on have been queued without a break. One model answers one call at a time; at this load a person waits minutes for each answer. Check GET /local-ai/api/usage for who calls how much.'),
  msg('PS-05 sync jobs are failing'),
  msg('A third-party sync failed — expired credentials are the usual reason.'),
  msg('Every browser refuses the stack once it has. Nobody renews it but the company: put the new certificate and key into certs/, re-run the check (README.md), then `docker compose restart caddy`.'),
  msg('Every browser refuses the stack once it has. Caddy signs these itself every few hours and has stopped: check `docker compose logs caddy` and that certs/caddy-ca/ is writable.'),
  msg('Nightly backup failed'),
  msg('Nightly backup did not run'),
];
