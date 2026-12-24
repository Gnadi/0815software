#!/usr/bin/env node
/**
 * The entry point of the setup image (setup.Dockerfile). One image, three jobs,
 * so a customer host needs Docker and nothing else:
 *
 *   docker run … 0815software-setup:<v>                       # the setup assistant
 *   docker run … 0815software-setup:<v> backup run <stack>    # backup.mjs, as backup.sh starts it
 *   docker run … 0815software-setup:<v> export-subject …      # what the stack holds about one person
 *
 * The assistant never gets the Docker socket. A backup job does — it must
 * `docker compose exec` into every container, exactly as the host script did —
 * and it is a short-lived run the host's cron starts, not a page in a browser.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const [command, ...rest] = process.argv.slice(2);

// Each script runs its own main() when argv[1] names it, as on the host.
const script = { backup: 'backup.mjs', 'export-subject': 'export-subject.mjs' }[command] ?? 'setup.mjs';
const args = script === 'setup.mjs' ? process.argv.slice(2) : rest;
process.argv = [process.argv[0], join(HERE, script), ...args];
await import(`./${script}`);
