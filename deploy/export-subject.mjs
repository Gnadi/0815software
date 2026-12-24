#!/usr/bin/env node
/**
 * Answer a subject access request against ONE customer's stack (GDPR Art. 15
 * and 20).
 *
 *   node deploy/export-subject.mjs --manifest ./customers/xy/manifest.json \
 *     --subject ada@example.com
 *
 * A controller who receives "send me everything you hold about me" has a month
 * to answer it, and reading a dozen SQLite files by hand is not an answer. This
 * asks every service and every module in the stack, and assembles one report
 * with the reply, the files beside it (docs/SUBJECT-EXPORT.md).
 *
 * It is deliberately explicit about its own limits. `gaps` names whoever could
 * not be asked and what was not possible, and as long as there is one the
 * report says it is not complete and the command fails: a module that is down
 * must not read as a module with nothing to say. `check_by_hand` in a module's
 * answer names the records that may or may not be about this person — nobody
 * but a human can decide that.
 *
 * Run against the running stack from the host, with the platform service
 * token from the stack's .env.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = `Usage:
  node deploy/export-subject.mjs --manifest <path> --subject <email> [--out <folder>]

Required:
  --manifest <path>   manifest.json of the customer stack
  --subject <email>   the data subject; an email address, or a PS-11 party id

Optional:
  --also <value>      another way this person is known: an IBAN, a name, an
                      earlier address. Repeatable. The bank statements in PS-12
                      know people by IBAN and name only, MOD-04 its creditors by
                      IBAN. A name finds places to check by hand, no more
  --out <folder>      write report.json and the files here; must be new or empty.
                      Without it the report goes to stdout and files stay unread
  --base <url>        reach the stack at this base instead of its public
                      addresses — e.g. http://localhost when tunnelling: a
                      service under its path, a module on its own port
  --token <value>     the stack's STACK_OPERATOR_TOKEN (granted \`export\`,
                      nothing else); read from the .env beside the
                      manifest when omitted

Exit code: 0 complete, 1 something is missing (see "gaps"), 2 wrong arguments`;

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

/** Long enough for a module that hashes a few thousand receipts; without an end, one that hangs would hold up all. */
const PATIENCE_MS = 5 * 60_000;

/** What a failed request says about itself: the source's own reason, where it gives one. */
async function failure(res) {
  if (res.status === 401 || res.status === 403) {
    return new Error(`refused STACK_OPERATOR_TOKEN (HTTP ${res.status}) — the stack was generated before this source answered it; run deploy/provision.mjs again`);
  }
  const body = await Promise.resolve(res.json()).catch(() => null);
  return new Error(typeof body?.error === 'string' ? `HTTP ${res.status}, ${body.error}` : `HTTP ${res.status}`);
}
const reasonOf = (err) => (err instanceof Error ? err.message : String(err));

/**
 * How else the platform knows this person: the modules file a customer under
 * PS-11's party id, also under one that was merged away since, and a name
 * finds the free text that mentions them.
 */
function knownFrom(sources) {
  const records = (id) => sources.find((s) => s.source === id)?.records ?? {};
  const parties = [...(records('ps-11-customers').parties ?? []), ...(records('ps-11-customers').merged_away ?? [])];
  const text = (values) => [...new Set(values.filter((v) => typeof v === 'string' && v.trim().length >= 3).map((v) => v.trim()))];
  return {
    parties: [...new Set(parties.map((p) => p.id).filter((id) => Number.isInteger(id)))],
    addresses: text(parties.map((p) => p.email)),
    names: text([...parties, ...(records('ps-01-identity').user ?? [])].map((p) => p.name)),
  };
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
 *   saveFile?: (source: string, file: { id: string, name: string }, bytes: Buffer) => string,
 *   fetchImpl?: (url: string, init?: { headers?: Record<string, string>, signal?: AbortSignal }) =>
 *     Promise<{ ok: boolean, status: number, json: () => Promise<any>, arrayBuffer?: () => Promise<ArrayBuffer> }>,
 * }} options `saveFile` puts one file away and says where; the injectable
 *   fetch keeps the tests offline, as elsewhere here
 * @returns {Promise<{ sources: any[], gaps: any[] }>}
 */
export async function collect(manifest, { subject, also = [], token, base, saveFile, fetchImpl = fetch }) {
  const sources = [];
  const gaps = [];
  const root = base?.replace(/\/+$/, '');
  const get = async (url) => {
    const res = await fetchImpl(url, { headers: { 'X-Service-Token': token }, signal: AbortSignal.timeout(PATIENCE_MS) });
    if (!res.ok) throw await failure(res);
    return res;
  };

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
    const url = `${root ?? `https://${manifest.domain}`}${service.routePrefix}`;
    const ask = async (who) => {
      const org = manifest.identityOrg ? `&org_slug=${encodeURIComponent(manifest.identityOrg)}` : '';
      return (await get(`${url}/api/export?subject=${encodeURIComponent(who)}${org}`)).json();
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
        reason: `could not be asked: ${reasonOf(err)}`,
        action:
          service.id === 'ps-11-customers'
            ? 'retry with the stack running: the modules were asked without the party ids it knows, and may have missed records'
            : 'retry with the stack running, or export this service by hand',
      });
    }
  }

  // The modules come second: PS-11 has said by then under which ids they file this person.
  const known = knownFrom(sources);
  const byParty = /^\d+$/.test(subject.trim());
  if (byParty) known.parties = [...new Set([Number(subject), ...known.parties])];
  // A module knows a sign-in name or an address, and a party id as such: given
  // one, the address PS-11 has for it is the subject — or none is.
  const who = byParty ? (known.addresses[0] ?? `party:${subject.trim()}`) : subject;
  const alsoKnown = [...new Set([...also, ...known.addresses, ...known.names])].filter((v) => v !== who);
  const query = new URLSearchParams([['subject', who], ...alsoKnown.map((v) => ['also', v]), ...known.parties.map((id) => ['party', String(id)])]);

  for (const mod of manifest.modules) {
    const url = `${root ? `${root}:${mod.port}` : mod.url}/api/subject-export`;
    try {
      const answer = await (await get(`${url}?${query}`)).json();
      // The address may lead to another program, or to a page that says 200 to everything.
      if (answer?.module !== mod.id || !Array.isArray(answer.sections) || !Array.isArray(answer.files)) throw new Error('the answer is not a subject export of this module');
      sources.push({ source: mod.id, ...answer });
      for (const file of answer.files.filter((f) => f.sha256 !== null)) {
        if (!saveFile) continue;
        try {
          const bytes = Buffer.from(await (await get(`${url}/file?${query}&file=${encodeURIComponent(file.id)}`)).arrayBuffer());
          if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error('its content is not what the module listed');
          file.saved_as = saveFile(mod.id, file, bytes);
        } catch (err) {
          gaps.push({ source: mod.id, kind: 'file', reason: `${file.id} (${file.name}) could not be fetched: ${reasonOf(err)}`, action: 'run again, or take the file from the module by hand' });
        }
      }
      if (!saveFile && answer.files.length > 0) {
        gaps.push({ source: mod.id, kind: 'file', reason: `${answer.files.length} file(s) are listed, not fetched`, action: 'run again with --out <folder>' });
      }
    } catch (err) {
      gaps.push({
        source: mod.id,
        kind: 'module',
        reason: `could not be asked: ${reasonOf(err)}`,
        action: `retry with the stack running and up to date, or inspect this module's database by hand (docker compose exec -u node ${mod.subdomain} node -e "…")`,
      });
    }
  }

  return { sources, gaps };
}

/** Records a human has to look at before the answer goes out. */
const toCheck = (source) => (source.check_by_hand ?? []).reduce((n, c) => n + c.records.length, 0);

/**
 * The folder an answer goes into. New or empty, so that two people's data
 * never lie in one; readable by its owner alone, as it holds what the whole
 * company knows about somebody.
 */
function folderFor(path) {
  const dir = resolve(path);
  if (existsSync(dir) && readdirSync(dir).length > 0) throw new Error(`${dir} is not empty — name a new folder for this person`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    /** `<module>/<table>-<id>-<name>`: the id keeps two files of one name apart, and no name leads out of the folder. */
    saveFile(source, file, bytes) {
      const name = basename(file.name).replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(-80);
      const path = join('files', source, `${file.id.replace(/[^\w-]+/g, '-')}-${name}`);
      mkdirSync(join(dir, 'files', source), { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, path), bytes, { mode: 0o600, flag: 'wx' });
      return path;
    },
    saveReport: (json) => writeFileSync(join(dir, 'report.json'), json, { mode: 0o600 }),
  };
}

export async function main(argv, { fetchImpl = fetch, out = console } = {}) {
  let args;
  let folder;
  try {
    args = parseArgs(argv);
    if (args.help) {
      out.log(USAGE);
      return 0;
    }
    if (args.out) folder = folderFor(args.out);
  } catch (err) {
    out.error(reasonOf(err));
    return 2;
  }

  const manifestPath = resolve(args.manifest);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const token = args.token ?? tokenFrom(manifestPath);
  const { sources, gaps } = await collect(manifest, { subject: args.subject, also: args.also, token, base: args.base, saveFile: folder?.saveFile, fetchImpl });
  const open = gaps.filter((gap) => !gap.action.startsWith('none'));
  const report = {
    subject: args.subject,
    ...(args.also ? { also: args.also } : {}),
    customer: manifest.customer,
    assembled_at: new Date().toISOString(),
    assembled_by: 'deploy/export-subject.mjs',
    complete: open.length === 0,
    records_to_check_by_hand: sources.reduce((n, s) => n + toCheck(s), 0),
    sources,
    gaps,
  };
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (!folder) out.log(json.trimEnd());
  else {
    folder.saveReport(json);
    out.log(`[export] ${sources.length} source(s) answered — ${join(resolve(args.out), 'report.json')}`);
    for (const s of sources.filter((s) => toCheck(s) > 0)) out.log(`[export] ${s.source}: ${toCheck(s)} record(s) to check by hand before this goes out (check_by_hand)`);
  }
  // On stderr, so that a report piped into a file does not swallow it.
  if (open.length > 0) out.error(['[export] INCOMPLETE:', ...open.map((gap) => `  ${gap.source}: ${gap.reason} — ${gap.action}`)].join('\n'));
  return open.length > 0 ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error(reasonOf(err));
      process.exitCode = 1;
    },
  );
}
