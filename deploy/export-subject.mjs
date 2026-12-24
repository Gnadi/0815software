#!/usr/bin/env node
/**
 * Answer a subject access request against ONE customer's stack (GDPR Art. 15
 * and 20).
 *
 *   node deploy/export-subject.mjs --manifest ./customers/xy/manifest.json \
 *     --subject ada@example.com
 *
 * A controller who receives "send me everything you hold about me" has a month
 * to answer it, and reading four SQLite files by hand is not an answer. This
 * asks every service in the stack that can be asked, and assembles one JSON
 * document with the reply.
 *
 * It is deliberately explicit about its own limits. The report lists what was
 * covered, what was skipped and why, so nobody mistakes it for the whole
 * answer: the MODULES hold the domain records (this person's invoices, their
 * tickets, their time entries) and have no export endpoint yet. Those have to
 * be added by hand, and the report says so, per module, rather than quietly
 * returning a document that looks complete.
 *
 * Run against the running stack from the host, with the platform service
 * token from the stack's .env.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = `Usage:
  node deploy/export-subject.mjs --manifest <path> --subject <email> [--out <file>]

Required:
  --manifest <path>   manifest.json of the customer stack
  --subject <email>   the data subject; an email address, or a PS-11 party id

Optional:
  --also <value>      another way this person is known: an IBAN, a name, an
                      earlier address. Repeatable. The bank statements in PS-12
                      know people by IBAN and name only
  --out <file>        write the report here (default: stdout)
  --base <url>        reach the services at this base instead of the stack's
                      public domain — e.g. http://localhost when tunnelling
  --token <value>     the stack's STACK_OPERATOR_TOKEN (granted \`export\`,
                      nothing else); read from the .env beside the
                      manifest when omitted`;

/** Services that can answer for a subject, and what identifies them there. */
const EXPORTERS = {
  'ps-01-identity': 'the platform user account, its roles, and its login history',
  'ps-02-workflow-engine': 'workflow inputs, events and webhook payloads that mention them',
  'ps-03-notification-hub': 'messages sent to this address, with their bodies',
  'ps-04-ai-platform': 'questions to and answers from models, and knowledge texts, that mention them',
  'ps-05-integration-hub': 'their connected accounts and what ran in their name (never the credentials)',
  'ps-07-audit-log': 'audit events they caused, and events that mention them',
  'ps-11-customers': 'the party master record, its references and merged duplicates',
  'ps-12-banking': 'bank entries by their IBAN or name, and payment orders they submitted',
  'ps-13-browser': 'browser sessions run for them and what happened in them',
};

/** Services with no subject-addressable personal data of their own. */
const NOT_APPLICABLE = {
  'ps-06-file-storage': 'holds opaque objects; the owning module knows which are theirs',
  'ps-08-payments': 'holds pseudonymous references and amounts — financial records, kept for statutory periods',
  'ps-09-search': 'is a mirror of module records; export from the source instead',
  'ps-10-number': 'holds counters only',
  'ps-14-local-models': 'holds no content and names the calling module, never a person',
  'ps-15-document-reading': 'holds hashes of documents it read, never their content',
};

function parseArgs(argv) {
  const raw = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help') return { help: true };
    if (!arg.startsWith('--')) throw new Error(`unexpected argument "${arg}"`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
    if (arg === '--also') raw.also = [...(raw.also ?? []), value];
    else raw[arg.slice(2)] = value;
    i += 1;
  }
  if (!raw.manifest) throw new Error(`missing --manifest\n\n${USAGE}`);
  if (!raw.subject) throw new Error(`missing --subject\n\n${USAGE}`);
  return { help: false, ...raw };
}

/**
 * The operator's machine token, from the .env next to the manifest. Its own
 * caller (`operator`), so a subject export is attributed to the operator and
 * no module's token can pull a whole party record out of PS-11.
 */
function tokenFrom(manifestPath) {
  const envPath = resolve(dirname(manifestPath), '.env');
  const line = readFileSync(envPath, 'utf8')
    .split('\n')
    .find((l) => l.startsWith('STACK_OPERATOR_TOKEN='));
  if (!line) throw new Error(`no STACK_OPERATOR_TOKEN in ${envPath} — pass --token`);
  return line.slice('STACK_OPERATOR_TOKEN='.length).trim();
}

/**
 * Ask every source in the stack and assemble the answer.
 *
 * @param {any} manifest the stack's manifest.json
 * @param {{
 *   subject: string,
 *   also?: string[],
 *   token: string,
 *   base?: string,
 *   fetchImpl?: (url: string, init?: { headers?: Record<string, string> }) =>
 *     Promise<{ ok: boolean, status: number, json: () => Promise<any> }>,
 * }} options the injectable fetch keeps the tests offline, as elsewhere here
 * @returns {Promise<{ sources: any[], gaps: any[] }>}
 */
export async function collect(manifest, { subject, also = [], token, base, fetchImpl = fetch }) {
  const sources = [];
  const gaps = [];

  for (const service of manifest.services) {
    const holds = EXPORTERS[service.id];
    if (!holds) {
      const why = NOT_APPLICABLE[service.id];
      // A service this file has never heard of is NOT one that holds nothing:
      // said so, PS-12 was reported empty with the person's bank entries in it.
      gaps.push(
        why
          ? { source: service.id, kind: 'service', reason: why, action: 'none — nothing here is addressable by a data subject' }
          : { source: service.id, kind: 'service', reason: 'has no subject export this tool knows of', action: "look into this service's database by hand" },
      );
      continue;
    }
    const url = base
      ? `${base.replace(/\/+$/, '')}${service.routePrefix}`
      : `https://${manifest.domain}${service.routePrefix}`;
    const ask = async (who) => {
      const org = manifest.identityOrg ? `&org_slug=${encodeURIComponent(manifest.identityOrg)}` : '';
      const res = await fetchImpl(`${url}/api/export?subject=${encodeURIComponent(who)}${org}`, { headers: { 'X-Service-Token': token } });
      if (res.status === 401 || res.status === 403) {
        throw new Error(`refused STACK_OPERATOR_TOKEN (HTTP ${res.status}) — the stack was generated before this service answered it; run deploy/provision.mjs again`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    };
    try {
      const answer = { source: service.id, holds, ...(await ask(subject)) };
      if (also.length > 0) answer.also = [];
      for (const who of also) answer.also.push(await ask(who));
      sources.push(answer);
      if (service.id === 'ps-12-banking' && also.length === 0) {
        gaps.push({
          source: service.id,
          kind: 'identifier',
          reason: 'bank entries name people by IBAN and name, and none was given',
          action: 'run again with --also <IBAN> --also <name>',
        });
      }
    } catch (err) {
      // A source that could not be asked is NOT an empty source — saying so is
      // the difference between an incomplete answer and a wrong one.
      gaps.push({
        source: service.id,
        kind: 'service',
        reason: `could not be asked: ${err instanceof Error ? err.message : String(err)}`,
        action: 'retry with the stack running, or export this service by hand',
      });
    }
  }

  // The modules hold the domain records. They have no export endpoint yet, so
  // the report names each one and what has to be looked at instead of leaving
  // a hole the reader cannot see.
  for (const mod of manifest.modules) {
    gaps.push({
      source: mod.id,
      kind: 'module',
      reason: 'modules have no subject export endpoint yet',
      action: `inspect this module's database by hand: docker compose exec -u node ${mod.subdomain} node -e "…" — the records keyed by the subject's email or customer id`,
    });
  }

  return { sources, gaps };
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  if (args.help) {
    console.log(USAGE);
    return;
  }

  const manifestPath = resolve(args.manifest);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const token = args.token ?? tokenFrom(manifestPath);

  collect(manifest, { subject: args.subject, also: args.also, token, base: args.base })
    .then(({ sources, gaps }) => {
      const report = {
        subject: args.subject,
        ...(args.also ? { also: args.also } : {}),
        customer: manifest.customer,
        assembled_at: new Date().toISOString(),
        assembled_by: 'deploy/export-subject.mjs',
        complete: gaps.every((gap) => gap.action.startsWith('none')),
        sources,
        gaps,
      };
      const json = `${JSON.stringify(report, null, 2)}\n`;
      if (args.out) {
        writeFileSync(resolve(args.out), json);
        console.log(`[export] ${sources.length} source(s) answered, ${gaps.length} gap(s) — ${args.out}`);
        if (!report.complete) {
          console.log('[export] INCOMPLETE — see "gaps": the modules hold domain records this cannot reach yet.');
        }
      } else {
        process.stdout.write(json);
      }
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
