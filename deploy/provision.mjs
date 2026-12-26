#!/usr/bin/env node
/**
 * Provision one customer's platform stack from a module selection.
 *
 *   node deploy/provision.mjs \
 *     --customer blaustern \
 *     --modules mod-04-invoice-billing,mod-13-offers \
 *     --domain blaustern.example.com \
 *     --out ./customers/blaustern
 *
 * Reads modules/registry.json, resolves the selection to the MINIMAL set of
 * Platform Services those modules actually reference, generates every secret
 * fresh, and writes a ready-to-run deployment: docker-compose.yml, .env,
 * Caddyfile, README.md and manifest.json. One stack per customer — see
 * docs/DEPLOYMENT-MODEL.md; this script automates that model, it does not
 * change it.
 *
 * Everything below the CLI is a pure function of the options, so
 * test/provision.test.ts can exercise resolution, secret generation and the
 * rendered artifacts offline, with no Docker.
 */
import { createHash, createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import { PROCEDURE_DOC, renderProcedureDoc } from './lib/procedure-doc.mjs';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  composeNameOf,
  grantsOf,
  internalUrlOf,
  languages,
  modules as allModules,
  peersOf,
  resolveSelection,
  schemaVersion,
  servicesOf,
  subdomainFor,
} from '../modules/registry.mjs';
import { toYaml } from './lib/yaml.mjs';
import { DEFAULT_IMAGE_REGISTRY, imageRef, REGISTRY as IMAGE_REGISTRY, releaseDigests, SETUP_IMAGE, thirdPartyRef, VERSION as IMAGE_VERSION } from './images.mjs';
import { CONFIG_FILE as BACKUP_CONFIG, renderConfig as renderBackupConfig } from './lib/backup-config.mjs';
import { ENGINE_DIGEST, ENGINE_IMAGE, engineMemoryMb, LOCAL_MODELS } from './local-models.mjs';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Value written for a required setting only the customer can supply. */
export const PLACEHOLDER = 'FILL-ME-IN';

/**
 * Env vars naming a directory the module persists into. In a container they
 * must live on the mounted volume, not in the image's working directory.
 */
const VOLUME_DIRS = {
  DOCUMENTS_DIR: '/data/documents',
  EXPORTS_DIR: '/data/exports',
  STORAGE_DIR: '/data/storage',
};

/**
 * The seller identity is one fact about the customer that several modules
 * print on their documents, and each of them reads it from its own env. The
 * generated stack therefore keeps SELLER_* stack-scoped rather than
 * duplicating it per module — see docs/CUSTOMER-MASTER-DATA.md for why that
 * duplication exists in the first place.
 */
const STACK_SCOPED_ENV = (name) => name.startsWith('SELLER_');

/** Services that answer `GET /api/export?subject=` (docs/PII-MAP.md, "Subject access"). */
export const SUBJECT_EXPORTERS = [
  'ps-01-identity',
  'ps-02-workflow-engine',
  'ps-03-notification-hub',
  'ps-04-ai-platform',
  'ps-05-integration-hub',
  'ps-07-audit-log',
  'ps-11-customers',
  'ps-12-banking',
  'ps-13-browser',
];

/**
 * How long a service keeps what names people, in days. On its own a service
 * keeps it for ever (or as its README says); a stack for a customer starts
 * with a period, written into .env where the operator sees it and changes it.
 * The audit trail gets ten years, its longest: it is one chain and cannot be
 * cut by subject, and among its events are those an auditor asks for
 * (§ 147 AO: up to ten years; § 132 BAO: seven).
 */
export const RETENTION_SETTINGS = [
  { service: 'ps-01-identity', name: 'AUTH_EVENT_RETENTION_DAYS', env: 'AUTH_EVENT_RETENTION_DAYS', days: 180, what: 'the sign-in log with its IP addresses' },
  { service: 'ps-02-workflow-engine', name: 'WORKFLOW_RETENTION_DAYS', env: 'RETENTION_DAYS', days: 365, what: 'ended workflows and delivered events' },
  { service: 'ps-03-notification-hub', name: 'MESSAGE_RETENTION_DAYS', env: 'RETENTION_DAYS', days: 365, what: 'sent messages with their text (the documents themselves stay in their module)' },
  { service: 'ps-07-audit-log', name: 'AUDIT_RETENTION_DAYS', env: 'RETENTION_DAYS', days: 3650, what: 'the audit trail; at most 3650, 0 keeps it for ever' },
];

/**
 * Stack plumbing that calls services with a machine token of its own, and the
 * one scope each needs: the ticker drives /api/tick on every tick-driven
 * service; `ops` is Alertmanager and the backup's ops-event script reporting
 * to PS-03; `operator` is deploy/export-subject.mjs asking every service that
 * knows people, and every module (planPeers), for a data subject's record. None
 * of them is a module, so none is in the registry.
 */
export const STACK_CALLERS = [
  { id: 'ticker', tokenVar: 'STACK_TICKER_TOKEN', grants: (service) => (service.tickDriven ? ['tick'] : null) },
  { id: 'ops', tokenVar: 'STACK_OPS_TOKEN', grants: (service) => (service.id === 'ps-03-notification-hub' ? ['ops'] : null) },
  { id: 'operator', tokenVar: 'STACK_OPERATOR_TOKEN', grants: (service) => (SUBJECT_EXPORTERS.includes(service.id) ? ['export'] : null) },
];

/** What to tell the operator about a value they have to fill in themselves. */
export const PLACEHOLDER_HINTS = {
  ACME_EMAIL: 'address the ACME CA (Let\u2019s Encrypt) mails about certificate problems',
  SMTP_HOST: 'the company\u2019s mail server, e.g. mail.firma.internal (README.md, "Email")',
  MAIL_FROM: 'the sender of every mail, e.g. Firma GmbH <rechnung@firma.de> — an address the mail server may send as',
  RESEND_API_KEY: 'API key of the Resend account mail is sent through',
  SELLER_ADDRESS: 'pipe-separated address lines, e.g. Beispielgasse 8/15|1010 Wien|Austria',
  SELLER_VAT_ID: 'VAT identification number, e.g. ATU12345678',
  SELLER_EMAIL: 'reply-to address printed on offers',
  SELLER_NAME: 'legal company name as it appears on invoices and offers',
  SELLER_IBAN: 'IBAN printed on invoices',
  SELLER_BIC: 'BIC printed on invoices',
};

/**
 * Where the stack is reached from. `public`: the internet, with certificates
 * from Let's Encrypt. `internal`: the company network only — nothing comes in
 * from outside, so Let's Encrypt cannot check this host and the certificate
 * must come from elsewhere (docs/NETWORK.md).
 */
export const NETWORKS = ['public', 'internal'];

/**
 * Where Caddy's certificate comes from. `acme`: Let's Encrypt, which must
 * reach this host on port 80/443. `files`: the company's own, put into
 * certs/ by its IT. `internal`: Caddy signs them with a certificate authority
 * of its own, whose root the IT hands to every device. Plain HTTP is not
 * offered: sessions use Secure cookies, and installable apps, push and the
 * camera only work over HTTPS.
 */
export const TLS_MODES = ['acme', 'files', 'internal'];

/** The certificate folder beside the stack, and what goes into it. */
export const CERT_DIR = 'certs';
export const CERT_FILE = `${CERT_DIR}/site.crt`;
export const KEY_FILE = `${CERT_DIR}/site.key`;
/** The company's root, so the assistant's health check can trust a `files` certificate. */
export const COMPANY_CA_FILE = `${CERT_DIR}/ca.crt`;
/**
 * The root PS-03 checks the company's mail server against, in a folder of its
 * own: certs/ holds private keys — of the certificate, of Caddy's authority —
 * and the service that talks to foreign mail servers must not be able to read
 * them. PS-03 sees this folder, and nothing else of certs/, as /certs.
 */
export const MAIL_CA_DIR = `${CERT_DIR}/mail`;
export const MAIL_CA_FILE = `${MAIL_CA_DIR}/ca.crt`;
/**
 * Caddy's own certificate authority (`--tls internal`), kept in the stack
 * folder rather than a volume: the root every device trusts must come back
 * with a restore, or every browser of the company warns at once.
 */
export const CADDY_CA_DIR = `${CERT_DIR}/caddy-ca`;
/** Where backup.mjs leaves the time of the last good backup for node-exporter. */
const TEXTFILE_DIR = 'monitoring/textfile';
export const CADDY_ROOT_FILE = `${CADDY_CA_DIR}/root.crt`;

/**
 * Endings no public certificate authority signs for: names that exist only
 * inside a network. With `--tls acme` they can never get a certificate.
 */
const PRIVATE_SUFFIXES = ['internal', 'local', 'lan', 'home.arpa', 'corp', 'home', 'intranet', 'private', 'localdomain'];
export function isPrivateName(domain) {
  return PRIVATE_SUFFIXES.some((suffix) => domain === suffix || domain.endsWith(`.${suffix}`));
}

/**
 * How PS-03 sends email (platform/ps-03-notification-hub README, "Sending
 * email"). `smtp`: the company's own mail server — what a stack in the
 * company network has. `resend`: the Resend API. `none`: nothing leaves;
 * every mail is only logged, which is a test stack, not a customer's.
 */
export const MAIL_MODES = ['smtp', 'resend', 'none'];

/**
 * What each service reaches outside the stack, and when (docs/NETWORK.md).
 * A company that lets nothing out by default needs this list to open exactly
 * these holes, and an auditor needs it to see that nothing else leaves. Every
 * entry is conditional: nothing here is called until someone configures it.
 * `deploy/test/egress.test.ts` holds it to the code — every `https://` host a
 * service's server code names is listed here, and every service has an entry,
 * so a new outbound call cannot ship without the list saying so.
 */
export const EGRESS = {
  'ps-01-identity': [
    { hosts: ['accounts.google.com', 'oauth2.googleapis.com', 'openidconnect.googleapis.com'], when: 'sign-in with Google, once configured' },
    { hosts: ['login.microsoftonline.com', 'graph.microsoft.com'], when: 'sign-in with Microsoft, once configured' },
    { hosts: ['github.com', 'api.github.com'], when: 'sign-in with GitHub, once configured' },
  ],
  'ps-02-workflow-engine': [{ hosts: [], when: 'webhooks to the addresses an operator configures (internal addresses only with EGRESS_ALLOW_HOSTS)' }],
  'ps-03-notification-hub': [
    { hosts: ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com', '*.notify.windows.com'], when: 'push to phones and browsers that subscribed' },
    { hosts: ['api.resend.com'], when: 'mail through Resend (--mail resend)' },
    { hosts: ['api.twilio.com'], when: 'SMS, once a Twilio channel is configured' },
    { hosts: [], when: 'Slack, Teams, Discord and webhook channels: the URL each channel names' },
  ],
  'ps-04-ai-platform': [
    { hosts: ['api.anthropic.com', 'api.openai.com', 'generativelanguage.googleapis.com', 'api.moonshot.ai'], when: 'an AI vendor, once its key is set and the vendor approved' },
  ],
  'ps-05-integration-hub': [
    { hosts: ['login.microsoftonline.com', 'graph.microsoft.com', 'workiq.svc.cloud.microsoft'], when: 'a Microsoft 365 connection' },
    { hosts: ['www.googleapis.com'], when: 'a Google connection' },
    { hosts: ['api.github.com'], when: 'a GitHub connection' },
    { hosts: ['api.stripe.com'], when: 'a Stripe connection' },
    { hosts: ['*.myshopify.com'], when: 'a Shopify connection (the shop’s own name)' },
    { hosts: ['api.search.brave.com'], when: 'web search, once its key is set' },
    { hosts: [], when: 'generic REST and GraphQL connections, IMAP mailboxes: the server each connection names' },
  ],
  'ps-06-file-storage': [],
  'ps-07-audit-log': [],
  'ps-08-payments': [{ hosts: ['api.stripe.com'], when: 'card payments, once a Stripe key is set' }],
  'ps-09-search': [],
  'ps-10-number': [],
  'ps-11-customers': [],
  'ps-12-banking': [{ hosts: [], when: 'the EBICS server of each bank connection' }],
  'ps-13-browser': [{ hosts: [], when: 'the sites the agents are sent to' }],
  'ps-14-local-models': [{ hosts: ['registry.ollama.ai'], when: 'the engine downloads the model on first start (and the hosts that registry redirects to)' }],
  'ps-15-document-reading': [],
};

/**
 * The mail settings in .env, and what PS-03 reads them as. All of them are
 * the operator's: a re-provision keeps whatever they set (carryOver), blank or
 * not, so switching SMTP_SECURE to tls survives adding a module.
 */
export const MAIL_SETTINGS = {
  smtp: ['SMTP_HOST', 'SMTP_SECURE', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_ALLOW_PLAINTEXT', 'SMTP_CA_FILE', 'MAIL_FROM'],
  resend: ['RESEND_API_KEY', 'MAIL_FROM'],
  none: [],
};

/**
 * Online payments (PS-08), the operator's like the mail settings: blank until
 * they have a Stripe account, and kept through a re-provision once filled in.
 */
export const PAYMENT_SETTINGS = ['STRIPE_SECRET_KEY', 'WEBHOOK_SECRET_STRIPE'];

export class ProvisionError extends Error {}

/** Fail with a message aimed at the operator, not a stack trace. */
function fail(message) {
  throw new ProvisionError(message);
}

// ── CLI ──────────────────────────────────────────────────────────────────────

const USAGE = `Usage:
  node deploy/provision.mjs --customer <slug> --modules <id,...> --domain <host> --out <dir>

Required:
  --customer <slug>     Customer identifier; names the Compose project and the
                        PS-01 organization (unless --org is given).
  --modules <id,...>    Comma-separated module ids from modules/registry.json.
  --domain <host>       Public domain. Modules get one subdomain each; the
                        Platform Services keep their subpath routes.
  --out <dir>           Output directory for the generated stack.

Optional:
  --org <slug>          PS-01 organization slug (default: the customer slug).
  --owner-email <email> Sign-in of the organization's first owner, created by
                        PS-01 on its first start (default: admin@<domain>).
  --acme-email <email>  Email Caddy registers with the ACME CA for TLS.
  --network <where>     public (default): reached from the internet.
                        internal: the company network only, no port open to
                        the internet — needs --tls files or internal.
  --tls <source>        Where the HTTPS certificate comes from:
                        acme (default with public): Let's Encrypt, which must
                          reach this host on port 80/443 from the internet.
                        files: the company's own, one certificate for every
                          name below, as certs/site.crt + certs/site.key.
                        internal: Caddy's own certificate authority; hand its
                          root (certs/caddy-ca/root.crt) to every device.
  --bind <ip>           Publish ports 80/443 on this address of the host only
                        (e.g. its address in the company network), not on all.
  --mail <how>          How email is sent (invoices, reminders, notifications):
                        smtp: the company's own mail server (SMTP_* in .env);
                        resend: the Resend API (RESEND_API_KEY in .env);
                        none (default): nothing is sent, only logged.
  --language <code>     The company's language: what the stack writes to people
                        by itself — notifications, mails, documents — because
                        nobody can ask their reader (${languages.map((l) => `${l.code} ${l.name}`).join(', ')}; default
                        ${languages[0].code}). On the screens everybody chooses their own.
  --source-db <id>      Point a module that accepts a source database at another
                        selected module's volume (mounted read-only). Optional:
                        without it such a module runs against its own data.
                        When the named module publishes a report_* view
                        contract, the consumer is restricted to those views
                        automatically (SOURCE_VIEWS_ONLY=true).
  --browsers <n>        Browsers PS-13 may run at once (1–20, default 2). Sets
                        BROWSER_MAX_SESSIONS and sizes PS-13's memory ceiling
                        to match: 0.5 GB plus 0.4 GB per browser, at least 2 GB
                        (docs/SERVER-SIZING.md).
  --image-version <v>   Run the release images CI built for v<v> (e.g. 1.2.0)
                        instead of building on this machine: the host then
                        needs Docker and nothing else. Without it, compose
                        builds every image from this checkout.
  --image-registry <p>  Where those images live (default
                        ${DEFAULT_IMAGE_REGISTRY}).
  --image-digests <f>   Pin every image to its digest from the release's
                        images-<v>.json (a CI artifact): compose then runs
                        exactly the bytes that release published, even if the
                        tag is pushed again. Kept on --force while the version stays.
  --all-services        Include every Platform Service, not just the ones the
                        selection references — PS-14 excepted, which only
                        --local-model brings.
  --local-model <id>    Run AI on this server: PS-14 and its engine container,
                        with this model downloaded on first start (${LOCAL_MODELS.map((m) => m.id).join(', ')}).
                        Needs PS-04 in the stack (a module that uses AI). The
                        engine's memory ceiling is the model's measured need
                        plus 1 GB (docs/LOCAL-AI.md, docs/SERVER-SIZING.md).
  --local-model-gpu     Hand the engine every NVIDIA GPU of the host (needs the
                        NVIDIA container toolkit). Without it the model runs on
                        the CPU: slower, but the same answers.
  --offline             For a host that reaches no registry: every image comes
                        from a bundle (deploy/bundle.mjs) loaded beforehand,
                        and compose never pulls (pull_policy: never). Needs
                        --image-version, and a certificate that needs no
                        internet (--tls files or internal).
  --admin-from <list>   Open the Platform Services' own addresses only to these
                        networks (203.0.113.7,10.0.0.0/24). People, modules,
                        payment and connector callbacks are not affected; whoever
                        administers a service by its API is. Without it every
                        service asks for its own sign-in, from anywhere.
  --force               Overwrite a non-empty --out.
  --keep-secrets        With --force: carry every secret and every filled-in
                        value of the .env already in --out into the new one,
                        so re-provisioning a running stack (a module added)
                        rotates nothing — above all not PS-12's EBICS_KEY_SECRET.
                        Without it every secret is new; the old .env stays
                        beside it as .env.<time> either way.
  --reset-options       With --force: do not take the options you left out
                        from the manifest.json already in --out. Otherwise a
                        re-run keeps the stack's --mail, --tls, --org and so
                        on, and says which.
  --help                Show this message.

Module ids:
${allModules.map((m) => `  ${m.id}`).join('\n')}`;

const FLAGS = new Set(['--all-services', '--force', '--keep-secrets', '--reset-options', '--local-model-gpu', '--offline', '--help']);
const OPTIONS = new Set(['--customer', '--modules', '--domain', '--out', '--org', '--acme-email', '--source-db', '--browsers', '--image-version', '--image-registry', '--owner-email', '--image-digests', '--local-model', '--network', '--tls', '--bind', '--mail', '--admin-from', '--language']);

/** The opt-in service that runs models on this server, its engine container and that one's volume. */
const LOCAL_AI = 'ps-14-local-models';
export const ENGINE_NAME = 'ps14-engine';
const ENGINE_VOLUME = 'ps14-engine-models';

/** PS-13's own default for BROWSER_MAX_SESSIONS (platform/ps-13-browser/server/config.ts). */
const DEFAULT_BROWSERS = 2;

/**
 * PS-13's memory ceiling in MB for n browsers at once. Measured (SERVER-SIZING
 * § 2): the first Chromium with its Playwright MCP ~400 MB, each further one
 * ~225 MB on a plain page; portals with heavy scripts weigh more, so 400 MB
 * each plus 512 MB for the service. Too low a ceiling does not make a run wait
 * for a free browser: the kernel kills Chromium mid-run. 2 GB stays the floor.
 */
export function browserMemoryMb(browsers) {
  return Math.max(2048, 512 + 400 * browsers);
}

/**
 * What a stack was provisioned with, as the flags that say it again. Every
 * release update runs this generator over a running stack; an option left out
 * then must not mean "back to the default" — a forgotten `--mail smtp` would
 * end the company's mail, a forgotten `--org` its sign-in.
 */
export function flagsOf(manifest) {
  /** @type {[string, string | true][]} */
  const flags = [];
  const add = (flag, value) => {
    if (value !== undefined && value !== null && value !== '' && value !== false) flags.push([flag, value === true ? true : String(value)]);
  };
  add('--org', manifest.identityOrg);
  add('--network', manifest.network);
  add('--tls', manifest.tls);
  add('--bind', manifest.bind);
  add('--mail', manifest.mail);
  add('--language', manifest.language);
  add('--admin-from', manifest.adminFrom?.join(','));
  add('--browsers', manifest.browsers);
  add('--source-db', manifest.modules?.find((m) => m.sourceDb)?.sourceDb);
  add('--local-model', manifest.localModel?.id);
  add('--local-model-gpu', manifest.localModel?.gpu === true);
  add('--image-version', manifest.images?.version);
  add('--image-registry', manifest.images?.registry);
  add('--all-services', manifest.allServices === true);
  add('--offline', manifest.offline === true);
  return flags;
}

/**
 * argv completed from the manifest.json of the stack it re-provisions, and
 * what was taken from there that is not the default anyway. Said on the
 * command line always wins.
 */
export function withKnownOptions(argv, manifest) {
  const given = new Set(argv.filter((a) => a.startsWith('--')));
  const added = [];
  for (const [flag, value] of flagsOf(manifest)) {
    if (given.has(flag)) continue;
    // Which card runs which model is one decision: another model decides it anew.
    if (flag === '--local-model-gpu' && given.has('--local-model')) continue;
    // A source database belongs to a module that may no longer be chosen.
    if (flag === '--source-db' && !(argv[argv.indexOf('--modules') + 1] ?? '').split(',').includes(value)) continue;
    added.push([flag, value]);
  }
  const defaults = { '--network': 'public', '--tls': 'acme', '--mail': 'none', '--language': languages[0].code, '--browsers': String(DEFAULT_BROWSERS), '--org': manifest.customer, '--image-registry': DEFAULT_IMAGE_REGISTRY };
  return {
    argv: [...argv, ...added.flatMap(([flag, value]) => (value === true ? [flag] : [flag, value]))],
    taken: added.filter(([flag, value]) => defaults[flag] !== value).map(([flag, value]) => (value === true ? flag : `${flag} ${value}`)),
  };
}

/** What a re-provision adds to and takes out of the stack. */
export function selectionChange(plan, manifest) {
  const before = new Set([...(manifest.modules ?? []), ...(manifest.services ?? [])].map((x) => x.id));
  const after = new Set([...plan.modules.map((m) => m.mod.id), ...plan.services.map((s) => s.service.id)]);
  return { added: [...after].filter((id) => !before.has(id)), removed: [...before].filter((id) => !after.has(id)) };
}

/** Parse argv into options. Throws a usage error on anything unrecognised. */
export function parseArgs(argv) {
  const raw = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (FLAGS.has(arg)) {
      raw[arg] = true;
      continue;
    }
    if (OPTIONS.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) fail(`${arg} needs a value`);
      raw[arg] = value;
      i += 1;
      continue;
    }
    fail(`unknown argument "${arg}"\n\n${USAGE}`);
  }
  if (raw['--help']) return { help: true };

  for (const required of ['--customer', '--modules', '--domain', '--out']) {
    if (!raw[required]) fail(`missing ${required}\n\n${USAGE}`);
  }
  const customer = raw['--customer'];
  if (!/^[a-z0-9][a-z0-9-]*$/.test(customer)) {
    fail(`--customer "${customer}" must be a lowercase slug (a-z, 0-9, dashes)`);
  }
  const domain = raw['--domain'];
  if (!/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(domain)) fail(`--domain "${domain}" is not a hostname`);
  const org = raw['--org'] ?? customer;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(org)) fail(`--org "${org}" must be a lowercase slug`);

  const moduleIds = raw['--modules']
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (moduleIds.length === 0) fail('--modules is empty');

  const browsers = raw['--browsers'] === undefined ? DEFAULT_BROWSERS : Number(raw['--browsers']);
  if (!Number.isInteger(browsers) || browsers < 1 || browsers > 20) {
    fail(`--browsers "${raw['--browsers']}" must be a whole number from 1 to 20`);
  }

  const ownerEmail = raw['--owner-email']?.trim().toLowerCase();
  if (ownerEmail !== undefined && !/^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(ownerEmail)) fail(`--owner-email "${ownerEmail}" is not an email address`);

  const imageVersion = raw['--image-version']?.replace(/^v/, '');
  if (imageVersion !== undefined && !IMAGE_VERSION.test(imageVersion)) {
    fail(`--image-version "${raw['--image-version']}" is not a release version like 1.2.0`);
  }
  const imageRegistry = raw['--image-registry'];
  if (imageRegistry !== undefined) {
    if (imageVersion === undefined) fail('--image-registry needs --image-version: without a version nothing is pulled');
    if (!IMAGE_REGISTRY.test(imageRegistry)) fail(`--image-registry "${imageRegistry}" must be a lowercase host/path like ${DEFAULT_IMAGE_REGISTRY}`);
  }
  let imageDigests;
  if (raw['--image-digests'] !== undefined) {
    if (imageVersion === undefined) fail('--image-digests needs --image-version: the digests belong to one release');
    const file = raw['--image-digests'];
    if (!existsSync(file)) fail(`--image-digests: ${file} does not exist`);
    try {
      imageDigests = releaseDigests(readFileSync(file, 'utf8'), { version: imageVersion, registry: imageRegistry ?? DEFAULT_IMAGE_REGISTRY });
    } catch (err) {
      fail(`--image-digests: ${err.message}`);
    }
  }

  const localModel = raw['--local-model'];
  if (localModel !== undefined && !LOCAL_MODELS.some((m) => m.id === localModel)) {
    fail(`--local-model "${localModel}" is not in PS-14's catalogue: ${LOCAL_MODELS.map((m) => m.id).join(', ')}`);
  }
  if (raw['--local-model-gpu'] && localModel === undefined) fail('--local-model-gpu needs --local-model: without a model there is nothing to run on it');

  const network = raw['--network'] ?? 'public';
  if (!NETWORKS.includes(network)) fail(`--network "${network}" must be one of: ${NETWORKS.join(', ')}`);
  const tlsRaw = raw['--tls'];
  if (tlsRaw !== undefined && tlsRaw.startsWith('dns')) {
    fail(`--tls "${tlsRaw}": certificates through a DNS challenge are not offered yet — use files (the company's own certificate) or internal (Caddy's own authority)`);
  }
  if (tlsRaw !== undefined && !TLS_MODES.includes(tlsRaw)) fail(`--tls "${tlsRaw}" must be one of: ${TLS_MODES.join(', ')}`);
  // No silent default in the company network: Let's Encrypt cannot reach the
  // host there, and a stack that comes up without a certificate looks like
  // it works until the first browser refuses it.
  if (network === 'internal' && tlsRaw === undefined) {
    fail('--network internal needs --tls files (the company\u2019s own certificate in certs/) or --tls internal (Caddy\u2019s own authority, whose root the IT hands to every device) — Let\u2019s Encrypt cannot reach a host the internet cannot reach');
  }
  if (network === 'internal' && tlsRaw === 'acme') {
    fail('--tls acme cannot work with --network internal: Let\u2019s Encrypt checks the host from the internet on port 80/443 — use --tls files or --tls internal');
  }
  const tls = tlsRaw ?? 'acme';
  if (tls === 'acme' && isPrivateName(domain)) {
    fail(`--domain "${domain}" exists only inside a network, and no public authority signs a certificate for it — use --network internal with --tls files or --tls internal, or a domain of the company`);
  }
  const mail = raw['--mail'] ?? 'none';
  if (!MAIL_MODES.includes(mail)) fail(`--mail "${mail}" must be one of: ${MAIL_MODES.join(', ')}`);
  const language = raw['--language'] ?? languages[0].code;
  if (!languages.some((l) => l.code === language)) fail(`--language "${language}" must be one of: ${languages.map((l) => l.code).join(', ')}`);
  const offline = raw['--offline'] === true;
  // Nothing to build from (npm needs the internet) and nowhere to pull from:
  // only released images, brought in as a bundle, can start there.
  if (offline && imageVersion === undefined) fail('--offline needs --image-version: a host without internet cannot build images, only load a release\u2019s from a bundle');
  if (offline && tls === 'acme') fail('--offline cannot use --tls acme: Let\u2019s Encrypt is on the internet — use --tls files or --tls internal');
  const bind = raw['--bind'];
  if (bind !== undefined) {
    const octets = bind.split('.');
    if (octets.length !== 4 || !octets.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255)) fail(`--bind "${bind}" is not an IPv4 address of this host`);
  }

  const adminFrom = raw['--admin-from']?.split(',').map((s) => s.trim()) ?? null;
  for (const range of adminFrom ?? []) {
    const [address, prefix, more] = range.split('/');
    const bits = isIP(address) === 4 ? 32 : isIP(address) === 6 ? 128 : 0;
    if (!bits || more !== undefined || (prefix !== undefined && !(/^\d{1,3}$/.test(prefix) && Number(prefix) >= 1 && Number(prefix) <= bits))) {
      fail(`--admin-from "${range}" is not an address or range like 203.0.113.7 or 10.0.0.0/24`);
    }
  }

  return {
    help: false,
    customer,
    org,
    domain,
    moduleIds,
    out: raw['--out'],
    acmeEmail: raw['--acme-email'],
    ownerEmail,
    sourceDb: raw['--source-db'],
    browsers,
    allServices: raw['--all-services'] === true,
    localModel,
    localModelGpu: raw['--local-model-gpu'] === true,
    force: raw['--force'] === true,
    keepSecrets: raw['--keep-secrets'] === true,
    resetOptions: raw['--reset-options'] === true,
    imageVersion,
    imageRegistry,
    imageDigests,
    network,
    tls,
    bind,
    mail,
    language,
    adminFrom,
    offline,
  };
}

// ── Secrets ──────────────────────────────────────────────────────────────────

/** 32 fresh random bytes as hex — the repo's standard secret strength. */
export function newSecret(bytes = 32) {
  return randomBytes(bytes).toString('hex');
}

/** Env-var prefix scoping a package's secrets in .env: "PS07_", "MOD04_". */
export function envPrefix(id) {
  const [kind, number] = id.split('-');
  return `${kind}${number}_`.toUpperCase();
}

/**
 * Which machine may call which service of THIS stack, with which scopes, and
 * under which .env variable its token lives — service id -> entries.
 *
 * Every caller has a token of its own (docs/PLATFORM-READINESS.md, item A2):
 * a module's `MODxx_PLATFORM_SERVICE_TOKEN`, a service's own when it calls
 * another (PS-01 -> PS-03), and the stack plumbing above. A service accepts
 * exactly the entries listed for it, so a module that does not list PS-12
 * holds no credential PS-12 knows, and the shop's token opens payments and
 * nothing else. Only services actually in the stack and actually wired are
 * counted: a module that cannot use SSO is never handed IDENTITY_URL, so it
 * gets no PS-01 grant either.
 */
export function planCallers({ modules, services }) {
  const byService = new Map(services.map((s) => [s.id, []]));
  const add = (serviceId, caller, tokenVar, scopes) => {
    if (scopes && byService.has(serviceId)) byService.get(serviceId).push({ caller, tokenVar, scopes });
  };
  for (const mod of modules) {
    for (const [serviceId, scopes] of Object.entries(grantsOf(mod))) {
      if (serviceId === 'ps-01-identity' && !mod.constraints.supportsSso) continue;
      add(serviceId, mod.id, `${envPrefix(mod.id)}PLATFORM_SERVICE_TOKEN`, scopes);
    }
  }
  for (const service of services) {
    for (const [serviceId, scopes] of Object.entries(grantsOf(service))) {
      add(serviceId, service.id, `${envPrefix(service.id)}PLATFORM_SERVICE_TOKEN`, scopes);
    }
  }
  for (const caller of STACK_CALLERS) {
    for (const service of services) add(service.id, caller.id, caller.tokenVar, caller.grants(service));
  }
  return byService;
}

/** SERVICE_CALLERS for one service, its tokens left to compose to interpolate from .env. */
export function renderServiceCallers(entries) {
  return entries.map(({ caller, tokenVar, scopes }) => `${caller}:\${${tokenVar}}:${scopes.join(',')}`).join(' ');
}

/** The .env variable holding the token one module presents to its peers. */
const peerTokenVar = (id) => `${envPrefix(id)}PEER_TOKEN`;

/**
 * Which module of THIS stack may ask which other for what — receiving module
 * id -> entries, the same shape as planCallers().
 *
 * A token opens no more than its holder needs: the shells (registry
 * `peers.scopes`) read summaries and sign people in, every other caller hands
 * records over. The shop calls nobody, so it holds no token at all. The
 * operator asks every module what it holds about a person (`export`,
 * server/subject-export.ts), and no module may ask another that.
 */
export function planPeers(modules) {
  const operator = STACK_CALLERS.find((c) => c.id === 'operator');
  const byModule = new Map(modules.map((m) => [m.id, []]));
  for (const mod of modules) {
    for (const peer of peersOf(mod)) {
      const target = modules.find((m) => m.id === peer.id);
      if (!target) continue;
      // Nobody signs in from a shell where the module keeps users of its own (MOD-01, 07, 09).
      const scopes = (mod.peers.scopes ?? ['transfer']).filter((s) => s !== 'session' || target.constraints.embeddable);
      byModule.get(peer.id).push({ caller: mod.id, tokenVar: peerTokenVar(mod.id), scopes });
    }
  }
  for (const entries of byModule.values()) entries.push({ caller: operator.id, tokenVar: operator.tokenVar, scopes: ['export'] });
  return byModule;
}

/** PEER_CALLERS for one module: hashes only, so what it holds opens nothing elsewhere. */
export function renderPeerCallers(entries) {
  return entries.map(({ caller, tokenVar, scopes }) => `${caller}:\${${tokenVar}_SHA256}:${scopes.join(',')}`).join(' ');
}

/**
 * Every secret the stack needs, freshly generated. Keys are the .env variable
 * names; nothing here can be a repo default and no two calls agree. Machine
 * tokens come from planCallers(): one per caller, never shared between two.
 */
export function generateSecrets(stack, secret = newSecret) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const service of stack.services) {
    for (const name of service.secrets) env[`${envPrefix(service.id)}${name}`] = secret();
  }
  for (const mod of stack.modules) {
    for (const name of mod.env.secrets) env[`${envPrefix(mod.id)}${name}`] = secret();
  }
  for (const entries of planCallers(stack).values()) {
    for (const { tokenVar } of entries) env[tokenVar] ??= secret();
  }
  for (const entries of planPeers(stack.modules).values()) {
    for (const { tokenVar } of entries) env[tokenVar] ??= secret();
  }
  return env;
}

// ── Planning ─────────────────────────────────────────────────────────────────

/**
 * The release a stack pulls. With digests, only those of the images it runs
 * are kept — and every one of them must be there: a stack half pinned would
 * look pinned in the manifest and still follow a tag for the rest.
 */
function imagesOf(version, registry, digests, stack) {
  if (!digests) return { version, registry };
  const ids = [...stack.services, ...stack.modules].map((x) => x.id);
  const missing = ids.filter((id) => !digests[id]);
  if (missing.length > 0) fail(`--image-digests: the digest list of ${version} has no image for ${missing.join(', ')}`);
  // The setup image runs the backups (backup.sh): pinned too when the list has it.
  if (digests[SETUP_IMAGE]) ids.push(SETUP_IMAGE);
  return { version, registry, digests: Object.fromEntries(ids.map((id) => [id, digests[id]])) };
}

/**
 * A re-provision of a pinned stack keeps its pins while the release stays the
 * same — dropping them silently would let the next `docker compose pull`
 * follow a re-pushed tag. A module added since needs the list again, and a
 * new version needs its own list or runs on tags: both said out loud.
 * Returns the plan and whether pins were carried.
 */
export function carryDigests(plan, existingManifestText) {
  if (!plan.images || plan.images.digests) return { plan, carried: false };
  let old;
  try {
    old = JSON.parse(existingManifestText)?.images;
  } catch {
    return { plan, carried: false };
  }
  if (!old?.digests || old.version !== plan.images.version || old.registry !== plan.images.registry) return { plan, carried: false };
  const ids = [...plan.services.map((s) => s.service.id), ...plan.modules.map((m) => m.mod.id)];
  const missing = ids.filter((id) => !old.digests[id]);
  if (missing.length > 0) {
    fail(`this stack is pinned to the ${old.version} digests, which have no image for ${missing.join(', ')} — pass --image-digests images-${old.version}.json again`);
  }
  if (old.digests[SETUP_IMAGE]) ids.push(SETUP_IMAGE);
  const digests = Object.fromEntries(ids.map((id) => [id, old.digests[id]]));
  return { plan: { ...plan, images: { ...plan.images, digests } }, carried: true };
}

/**
 * Turn options into everything the renderers need. Pure: no filesystem, no
 * randomness beyond the injected secret generator.
 */
export function planStack(options, { secret = newSecret, now = () => new Date() } = {}) {
  const stack = resolveSelection(options.moduleIds, {
    allServices: options.allServices,
    optIn: options.localModel ? [LOCAL_AI] : [],
  });
  const serviceById = new Map(stack.services.map((s) => [s.id, s]));
  // PS-14 answers PS-04 only: no module calls it directly, so without PS-04
  // the engine would hold gigabytes of memory for nobody.
  if (options.localModel && !serviceById.has('ps-04-ai-platform')) {
    fail('--local-model needs PS-04 in the stack: select a module that uses AI, or add --all-services');
  }
  const localModel = options.localModel
    ? { id: options.localModel, gpu: options.localModelGpu === true, memoryMb: engineMemoryMb(options.localModel) }
    : null;

  // A module that ACCEPTS a source database can be pointed at another module's
  // volume — optionally. Without --source-db it is provisioned standalone and
  // reports on its own data, which is the module's own documented default; the
  // generator has no business inventing a dependency the code does not have.
  const acceptsSource = stack.modules.filter((m) => m.constraints.acceptsSourceDb);
  if (options.sourceDb) {
    if (acceptsSource.length === 0) {
      fail(`--source-db was given but no selected module accepts a source database — drop the flag`);
    }
    if (!stack.modules.some((m) => m.id === options.sourceDb)) {
      fail(`--source-db "${options.sourceDb}" is not in --modules; a stack can only mount a volume it creates`);
    }
    if (acceptsSource.some((m) => m.id === options.sourceDb)) {
      fail(`--source-db "${options.sourceDb}" reports on a source database itself — pick a different module`);
    }
  }

  const sourceModule = options.sourceDb ? stack.modules.find((m) => m.id === options.sourceDb) : null;

  const secrets = generateSecrets(stack, secret);
  const callers = planCallers(stack);
  const peers = planPeers(stack.modules);

  const placeholders = [];
  const settings = {};
  const addSetting = (name, value) => {
    settings[name] = value;
    if (value === PLACEHOLDER && !placeholders.includes(name)) placeholders.push(name);
  };
  addSetting('PLATFORM_DOMAIN', options.domain);
  addSetting('IDENTITY_ORG', options.org);
  const network = options.network ?? 'public';
  const tls = options.tls ?? 'acme';
  // Only Let's Encrypt mails about certificates; nobody else reads it.
  if (tls === 'acme') addSetting('ACME_EMAIL', options.acmeEmail ?? PLACEHOLDER);
  // PS-01 creates the organization and this first owner on its first start
  // (with PS01_OWNER_PASSWORD) — production loads no demo accounts. Only a
  // sign-in name: nothing is sent to it, so a default under the domain works.
  if (serviceById.has('ps-01-identity')) addSetting('OWNER_EMAIL', options.ownerEmail ?? `admin@${options.domain}`);
  // Mail goes out through PS-03 only: without it in the stack there is nothing to configure.
  const language = options.language ?? languages[0].code;
  const mail = serviceById.has('ps-03-notification-hub') ? (options.mail ?? 'none') : 'none';
  if (mail === 'smtp') {
    addSetting('SMTP_HOST', PLACEHOLDER);
    addSetting('SMTP_SECURE', 'starttls');
    addSetting('SMTP_PORT', '');
    addSetting('SMTP_USER', '');
    addSetting('SMTP_PASSWORD', '');
    addSetting('SMTP_ALLOW_PLAINTEXT', '');
    addSetting('SMTP_CA_FILE', '');
  }
  if (mail === 'resend') addSetting('RESEND_API_KEY', PLACEHOLDER);
  if (mail !== 'none') addSetting('MAIL_FROM', PLACEHOLDER);
  // Blank, not a placeholder: a stack without online payments is a whole one.
  if (serviceById.has('ps-08-payments')) for (const name of PAYMENT_SETTINGS) addSetting(name, '');

  for (const r of RETENTION_SETTINGS) if (serviceById.has(r.service)) addSetting(r.name, String(r.days));

  const plannedModules = stack.modules.map((mod) => {
    const subdomain = subdomainFor(mod);
    const prefix = envPrefix(mod.id);
    const url = `https://${subdomain}.${options.domain}`;

    const env = {
      NODE_ENV: 'production',
      PORT: String(mod.defaultPort),
      // Caddy is the single hop in front of every module here; without this
      // the per-IP rate limiter sees only Caddy's address and throttles the
      // whole customer as one client.
      TRUST_PROXY: '1',
      // Notifications, mails and documents: nobody can ask their reader.
      DEFAULT_LANGUAGE: language,
    };
    // This module's OWN token — only when some service of the stack accepts it.
    const ownToken = `${prefix}PLATFORM_SERVICE_TOKEN`;
    if (secrets[ownToken] !== undefined) env.PLATFORM_SERVICE_TOKEN = `\${${ownToken}}`;
    if (secrets[peerTokenVar(mod.id)] !== undefined) env.PEER_TOKEN = `\${${peerTokenVar(mod.id)}}`;
    env.PEER_CALLERS = renderPeerCallers(peers.get(mod.id));
    for (const name of mod.env.secrets) env[name] = `\${${prefix}${name}}`;

    for (const service of servicesOf(mod)) {
      if (service.urlEnv === 'IDENTITY_URL' && !mod.constraints.supportsSso) continue;
      if (!serviceById.has(service.id)) continue;
      env[service.urlEnv] = internalUrlOf(service);
    }
    if (mod.constraints.supportsSso && serviceById.has('ps-01-identity')) {
      env.IDENTITY_ORG = '${IDENTITY_ORG}';
    }
    // A module that takes PS-02 deliveries (registry env WORKFLOW_CALLBACK_URL)
    // is told its own address as PS-02 reaches it: inside the stack, on the
    // module hosts PS-02's egress allows — never the public URL.
    if (mod.env.optional.includes('WORKFLOW_CALLBACK_URL') && serviceById.has('ps-02-workflow-engine')) {
      env.WORKFLOW_CALLBACK_URL = `http://${subdomain}:${mod.defaultPort}/hooks/ps-02`;
    }
    // A module that bounds its own wait on PS-04 must outwait PS-04's wait on
    // a local model (600 s, below): otherwise a cold model fails the call in
    // the module while PS-04 still has the answer coming, and the reason the
    // person reads is a timeout instead of PS-04's.
    if (localModel && env.AI_URL && mod.env.optional.includes('AI_TIMEOUT_SECONDS')) env.AI_TIMEOUT_SECONDS = '660';
    // …and one that reads documents through PS-15 must outwait PS-15's own
    // wait on PS-04 (660 s, below), one hop further out.
    if (localModel && env.READING_URL && mod.env.optional.includes('READING_TIMEOUT_SECONDS')) env.READING_TIMEOUT_SECONDS = '720';
    // The signed acceptance link must be the customer-facing URL, never an
    // internal container hostname.
    if (mod.constraints.needsPublicBaseUrl) env.PUBLIC_BASE_URL = url;

    for (const name of mod.env.required) {
      const varName = STACK_SCOPED_ENV(name) ? name : `${prefix}${name}`;
      addSetting(varName, PLACEHOLDER);
      env[name] = `\${${varName}}`;
    }
    for (const [name, path] of Object.entries(VOLUME_DIRS)) {
      if (mod.env.optional.includes(name)) env[name] = path;
    }

    // Only set when the operator asked for it: an unset SOURCE_DB_PATH is what
    // makes the module generate/keep its own source, so leaving it out is the
    // standalone deployment, not a missing setting.
    const sourceOf = mod.constraints.acceptsSourceDb ? (options.sourceDb ?? null) : null;
    // When the source module publishes a report_* view contract, the consumer
    // is restricted to it automatically — that pairing is the whole point of
    // the contract, and leaving it to a hand edit of .env means the default
    // deployment reads the source's private tables. Driven entirely by the
    // registry flag: no module id appears in this generator.
    const sourceViewsOnly = sourceOf !== null && sourceModule?.constraints.publishesReportViews === true;
    if (sourceOf) {
      env.SOURCE_DB_PATH = '/source/data.db';
      // config.ts reads `SOURCE_VIEWS_ONLY === 'true'`, so emit exactly that.
      if (sourceViewsOnly) env.SOURCE_VIEWS_ONLY = 'true';
    }

    return { mod, subdomain, url, prefix, env, sourceOf, sourceViewsOnly, volume: `${subdomain}-data` };
  });

  // Services refuse outbound calls into private address space, which is where
  // this whole stack lives. Only a service that legitimately rings back into a
  // module (registry `callsModules`: workflow and notification webhooks) gets
  // the module hosts as the exception. No service host is ever on the list: a
  // webhook pointed at PS-01 or PS-12 would otherwise reach their internal
  // routes from inside the network.
  const moduleHosts = plannedModules.map((m) => m.subdomain).sort().join(',');

  const plannedServices = stack.services.map((service) => {
    const name = composeNameOf(service);
    const prefix = envPrefix(service.id);
    /** @type {Record<string, string>} */
    const env = {
      NODE_ENV: 'production',
      PORT: String(service.defaultPort),
      // As for the modules: one reverse proxy (Caddy) in front of the service.
      TRUST_PROXY: '1',
    };
    // What it writes to people itself (registry `writesToPeople`), as the modules do.
    if (service.writesToPeople) env.DEFAULT_LANGUAGE = language;
    if (service.callsModules && moduleHosts) env.EGRESS_ALLOW_HOSTS = moduleHosts;
    for (const secretName of service.secrets) env[secretName] = `\${${prefix}${secretName}}`;
    // Set even when empty: unset means "dev token, every scope" outside
    // production, and an empty list is the explicit "no machine may call".
    env.SERVICE_CALLERS = renderServiceCallers(callers.get(service.id));
    const ownToken = `${prefix}PLATFORM_SERVICE_TOKEN`;
    if (secrets[ownToken] !== undefined) env.PLATFORM_SERVICE_TOKEN = `\${${ownToken}}`;
    if (service.id === 'ps-03-notification-hub') {
      // The backup's ops-event script reports as the `ops` caller, as Alertmanager does.
      env.OPS_EVENT_TOKEN = '${STACK_OPS_TOKEN}';
      // The mail settings are the operator's, in .env; compose only passes them on.
      for (const name of MAIL_SETTINGS[mail]) env[name] = `\${${name}}`;
      // Push services reject a VAPID token without a contact (RFC 8292 §2.1).
      env.VAPID_SUBJECT = `mailto:${options.acmeEmail ?? `ops@${options.domain}`}`;
    }
    for (const r of RETENTION_SETTINGS) if (r.service === service.id) env[r.env] = `\${${r.name}}`;
    if (service.id === 'ps-08-payments') {
      for (const name of PAYMENT_SETTINGS) env[name] = `\${${name}}`;
      // Where a customer lands after paying when the module named no page.
      env.CHECKOUT_RETURN_URL = `https://${options.domain}`;
    }
    if (service.id === 'ps-05-integration-hub') {
      // The connector gateway's sign-in comes back here (/oauth/callback), and
      // remote servers read its client document (/oauth/client.json) here.
      env.SELF_BASE_URL = `https://${options.domain}${service.routePrefix}`;
      // …and may send the browser on only to a module that drives connectors.
      env.GATEWAY_RETURN_ORIGINS = plannedModules
        .filter((m) => (grantsOf(m.mod)[service.id] ?? []).includes('connectors'))
        .map((m) => m.url)
        .sort()
        .join(' ');
    }
    if (service.id === 'ps-01-identity') {
      env.OWNER_ORG = '${IDENTITY_ORG}';
      env.OWNER_EMAIL = '${OWNER_EMAIL}';
      env.SELF_BASE_URL = `https://${options.domain}${service.routePrefix}`;
      // Security events to the person (new device, factor off, …) go through PS-03.
      if (serviceById.has('ps-03-notification-hub')) env.NOTIFICATION_URL = internalUrlOf(serviceById.get('ps-03-notification-hub'));
      // Who left (disabled, erased) as an event, so MOD-18 has PS-05 forget their sign-ins (PS-01 server/leavers.ts).
      if (serviceById.has('ps-02-workflow-engine')) env.WORKFLOW_URL = internalUrlOf(serviceById.get('ps-02-workflow-engine'));
    } else if (serviceById.has('ps-01-identity')) {
      // Identity seam on: PS-01-issued sessions are accepted by this service.
      env.IDENTITY_URL = internalUrlOf(serviceById.get('ps-01-identity'));
      env.IDENTITY_ORG = '${IDENTITY_ORG}';
    }
    if (service.id === 'ps-07-audit-log' && serviceById.has('ps-02-workflow-engine')) {
      // Modules' activity as events for PS-02 (PS-07 server/forward.ts).
      env.WORKFLOW_URL = internalUrlOf(serviceById.get('ps-02-workflow-engine'));
    }
    if (service.id === 'ps-13-browser') {
      env.CHROMIUM_PATH = '/usr/bin/chromium-browser';
      env.BROWSER_MAX_SESSIONS = String(options.browsers ?? DEFAULT_BROWSERS);
      // Chromium's own sandbox needs kernel rights a container does not have
      // (it starts with "No usable sandbox"). Here the container is the fence.
      env.BROWSER_SANDBOX = 'container';
    }
    if (service.id === 'ps-05-integration-hub' && serviceById.has('ps-13-browser')) {
      // The browser connector opens its sessions there (PS-05 server/browser.ts).
      env.BROWSER_URL = internalUrlOf(serviceById.get('ps-13-browser'));
    }
    if (service.id === LOCAL_AI && localModel) {
      env.ENGINE_URL = `http://${ENGINE_NAME}:11434`;
      env.LOCAL_MODEL = localModel.id;
      // The engine's ceiling, so PS-14 refuses what the kernel would kill.
      env.LOCAL_MODELS_MEMORY_MB = String(localModel.memoryMb);
      env.LOCAL_MODELS_GPU = String(localModel.gpu);
      // The operator chose the model by provisioning it: download on first start.
      env.LOCAL_MODELS_AUTO_INSTALL = 'true';
    }
    if (service.id === 'ps-15-document-reading' && serviceById.has('ps-04-ai-platform')) {
      // What only a model reads — a scan, or a text by class — PS-15 asks PS-04.
      env.AI_URL = internalUrlOf(serviceById.get('ps-04-ai-platform'));
      // PS-04 waits up to 600 s on a local model; PS-15 must wait longer.
      if (localModel) env.AI_TIMEOUT_SECONDS = '660';
    }
    if (service.id === 'ps-04-ai-platform' && localModel) {
      env.LOCAL_MODELS_URL = internalUrlOf(serviceById.get(LOCAL_AI));
      // A model loading from disk on a CPU takes minutes before its first
      // word; at the default 120 s PS-04 gives up on the very answer it waits
      // for and falls back to the next model, which then loads too.
      env.PROVIDER_TIMEOUT_SECONDS = '600';
    }
    return { service, name, prefix, env, volume: `${name}-data` };
  });

  const byId = new Map(plannedModules.map((p) => [p.mod.id, p]));
  for (const planned of plannedModules) {
    const source = planned.sourceOf ? byId.get(planned.sourceOf) : null;
    planned.sourceVolume = source ? source.volume : null;
    planned.sourceSubdomain = source ? source.subdomain : null;

    // Module-to-module wiring, declared in the registry's `peers`. Only wired
    // when the peer is in the SAME stack — a customer who did not license
    // MOD-13 gets a MOD-04 with no OFFERS_URL, which is exactly the standalone
    // behaviour.
    //
    // `urlEnv` is the INTERNAL container URL and is what a consumer calls
    // server-side. `publicUrlEnv`, when a consumer declares one, is the
    // customer-facing origin — a browser cannot reach a container name, so an
    // iframe src or a deep link needs the public one. Conflating them produces
    // a board of frames that fail to load with nothing in any log.
    planned.peers = [];
    for (const peer of peersOf(planned.mod)) {
      const target = byId.get(peer.id);
      if (!target) continue;
      planned.env[peer.urlEnv] = `http://${target.subdomain}:${target.mod.defaultPort}`;
      if (peer.publicUrlEnv) planned.env[peer.publicUrlEnv] = target.url;
      planned.peers.push({ ...peer, subdomain: target.subdomain });
    }
  }

  // SHELL_ORIGIN is the other half of the embed seam, and it points the other
  // way: a shell names its peers, and every embeddable peer must name the shell
  // back. Set here rather than in the registry because it depends on the
  // SELECTION — with no shell in the stack nothing frames anything, and every
  // module must keep its blanket X-Frame-Options: DENY.
  //
  // A shell is identified by what it DECLARES, never by its id: a module that
  // asks for a peer's public origin is precisely a module that will put that
  // peer in a browser — an iframe or a link — which is exactly the relationship
  // SHELL_ORIGIN authorises.
  //
  // ACCUMULATED, not assigned. This comment used to claim a second shell would
  // need no change here, and that was wrong: with `=` the last shell in the
  // list won and every earlier one framed nothing, which from inside that
  // frame is indistinguishable from a broken module. A stack can legitimately
  // run both — MOD-15 Workspace summarises modules, MOD-16 Mosaic frames them
  // whole — so the variable is a comma-separated list and each shell appends.
  const shells = plannedModules.filter((p) => peersOf(p.mod).some((peer) => peer.publicUrlEnv));
  for (const planned of plannedModules) {
    if (!planned.mod.constraints.embeddable) continue;
    const origins = shells.filter((shell) => shell !== planned).map((shell) => shell.url);
    if (origins.length > 0) planned.env.SHELL_ORIGIN = origins.join(',');
  }

  return {
    customer: options.customer,
    org: options.org,
    domain: options.domain,
    generatedAt: now().toISOString(),
    allServices: options.allServices,
    localModel,
    network,
    tls,
    bind: options.bind ?? null,
    adminFrom: options.adminFrom ?? null,
    mail,
    language,
    // Pull the release CI built, or build from this checkout (null).
    images: options.imageVersion ? imagesOf(options.imageVersion, options.imageRegistry ?? DEFAULT_IMAGE_REGISTRY, options.imageDigests, stack) : null,
    // Images come from a bundle, never from a registry (deploy/bundle.mjs).
    offline: options.offline === true,
    needsTicker: stack.needsTicker,
    tickTargets: stack.services.filter((s) => s.tickDriven),
    modules: plannedModules,
    services: plannedServices,
    secrets,
    settings,
    placeholders,
  };
}

// ── Filling in and carrying over ─────────────────────────────────────────────

/**
 * One customer-supplied value as Compose's .env reader will take it back.
 * Unquoted, Compose interpolates `$` and cuts at ` #`, so a seller name like
 * "Kunst & Co #2" would reach the invoice as "Kunst & Co". Such a value is
 * single-quoted (taken literally); one that cannot be quoted either — a line
 * break, or a quote of both kinds — is refused instead of written wrong.
 */
export function formatEnvValue(name, value) {
  const text = String(value);
  if (/[\r\n\0]/.test(text)) fail(`${name} must be a single line`);
  const plain = !/[$\\]| #|^['"\s]|\s$/.test(text);
  if (plain) return text;
  if (text.includes("'")) fail(`${name} may not combine a ' with $, a backslash, " #" or surrounding spaces`);
  return `'${text}'`;
}

/**
 * KEY=value lines of a generated .env, quotes as formatEnvValue writes them.
 * Lenient on purpose: an operator may have added comments or blank lines.
 */
export function parseDotEnv(text) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (!match) continue;
    let value = match[2];
    if (/^'.*'$/.test(value) || /^".*"$/.test(value)) value = value.slice(1, -1);
    out[match[1]] = value;
  }
  return out;
}

/**
 * Fill customer settings the plan left as FILL-ME-IN — the seller identity,
 * the ACME contact — so the generated .env needs no editor afterwards.
 * Only names the plan actually asks for are taken; an empty value leaves the
 * placeholder (and the smoke test's complaint about it) in place.
 */
export function fillSettings(plan, values = {}) {
  const settings = { ...plan.settings };
  for (const [name, raw] of Object.entries(values)) {
    if (!(name in settings)) continue;
    const value = String(raw ?? '').trim();
    if (value === '' || value === PLACEHOLDER) continue;
    formatEnvValue(name, value);
    // PS-03 refuses these at start-up too; said here, the operator hears it before the stack is written.
    if (name === 'SMTP_SECURE' && !['starttls', 'tls', 'none'].includes(value)) fail(`SMTP_SECURE "${value}" must be starttls, tls or none`);
    if ((name === 'ACME_EMAIL' || name === 'OWNER_EMAIL' || name === 'MAIL_FROM') && !/^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(value)) fail(`${name} "${value}" is not an email address`);
    settings[name] = value;
  }
  const placeholders = plan.placeholders.filter((name) => settings[name] === PLACEHOLDER);
  return { ...plan, settings, placeholders };
}

/**
 * Keep what a stack is already running with. Every secret the new plan shares
 * with the old .env keeps its old value — a rotated SESSION_SECRET logs
 * everyone out, a rotated EBICS_KEY_SECRET makes every stored bank key
 * undecryptable (docs/PROVISIONING.md, section 5). A setting still blank in
 * the new plan takes the value the operator filled in last time. Secrets the
 * old stack did not have (a module was added) stay freshly generated.
 *
 * What the new plan has no use for is kept too, in a section of its own: the
 * volume of a service left out this time still holds data under its key (the
 * bank keys under EBICS_KEY_SECRET, a connector's tokens), and a line the
 * operator added is theirs. `leftOver` names those lines.
 */
export function carryOver(plan, existingEnvText) {
  const old = parseDotEnv(existingEnvText);
  const secrets = { ...plan.secrets };
  const kept = [];
  for (const name of Object.keys(secrets)) {
    if (old[name] && old[name] !== PLACEHOLDER) {
      secrets[name] = old[name];
      kept.push(name);
    }
  }
  const settings = { ...plan.settings };
  for (const name of Object.keys(settings)) {
    if (settings[name] === PLACEHOLDER && old[name] && old[name] !== PLACEHOLDER) settings[name] = old[name];
    // The mail and payment settings are the operator's, blank defaults and all: what they
    // set (SMTP_SECURE=tls, a user) survives a module being added.
    if (MAIL_SETTINGS.smtp.includes(name) || MAIL_SETTINGS.resend.includes(name) || PAYMENT_SETTINGS.includes(name)) {
      if (name in old && old[name] !== PLACEHOLDER) settings[name] = old[name];
    }
    // PS-01 read it once, on the first start; a different value now would
    // name an owner who does not exist. The .env keeps saying who it is.
    if (name === 'OWNER_EMAIL' && old[name]) settings[name] = old[name];
  }
  const placeholders = plan.placeholders.filter((name) => settings[name] === PLACEHOLDER);
  /** Line by line as it stands: these values are not ours to read or quote anew. */
  const extras = {};
  for (const line of existingEnvText.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match || match[1] in secrets || match[1] in settings || match[2] === PLACEHOLDER) continue;
    // Written anew from the token it belongs to: a second line further down would win, with the old one's hash.
    if (match[1].endsWith('_SHA256') && match[1].slice(0, -'_SHA256'.length) in secrets) continue;
    extras[match[1]] = match[2];
  }
  return { plan: { ...plan, secrets, settings, placeholders, extras }, kept, leftOver: Object.keys(extras) };
}

// ── Renderers ────────────────────────────────────────────────────────────────

/**
 * Build context for the images: a path from the generated directory back to
 * this repository. Relative while the stack lives inside the repo (so the
 * directory can be committed and cloned), absolute otherwise.
 */
export function buildContextFor(outDir) {
  const abs = resolve(outDir);
  const rel = relative(abs, REPO_ROOT);
  const inside = !relative(REPO_ROOT, abs).startsWith('..');
  // Forward slashes on every OS: Compose reads them everywhere, and a stack
  // generated on Windows must still build when its folder moves to Linux.
  if (!inside) return REPO_ROOT.replace(/[\\/]$/, '').split('\\').join('/');
  return rel === '' ? '.' : rel.split('\\').join('/');
}

/**
 * Docker keeps a container's output for ever unless told otherwise, and the
 * services log every request: on a small server the log would fill the disk the
 * databases are on. 50 MB each, the oldest dropped first.
 */
const LOGGING = { driver: 'json-file', options: { 'max-size': '10m', 'max-file': '5' } };

/**
 * A leak in one container must not take the memory of the others. A service
 * idles at ~70 MB (docs/SERVER-SIZING.md); this leaves room for a large import
 * or report, and V8 sizes its heap to half of it.
 */
const MEMORY = '1g';

/**
 * What a container of ours may do: nothing but write its volume. The three
 * capabilities are what deploy/run-as-node.mjs needs to hand that volume to the
 * `node` user and become it; the service itself runs with none. Its own disk is
 * read-only, so whoever gets code to run in one cannot change the program that
 * starts again tomorrow. /tmp is memory and empty after a restart.
 */
const FENCE = {
  read_only: true,
  tmpfs: ['/tmp'],
  mem_limit: MEMORY,
  cap_drop: ['ALL'],
  cap_add: ['CHOWN', 'SETUID', 'SETGID'],
  security_opt: ['no-new-privileges:true'],
};

const HEALTHCHECK = (port, path) => ({
  test: ['CMD', 'wget', '-qO-', `http://localhost:${port}${path}`],
  interval: '30s',
  timeout: '5s',
  retries: 3,
  start_period: '20s',
});

/**
 * The release as a compose file names it. Offline, by tag alone: `docker load`
 * restores tags, but the classic image store forgets the registry digest, so
 * a `@sha256:` reference would not find the loaded image and compose would
 * try to pull it. The pins still guard the bytes — bundle.mjs refuses to pack
 * an image whose digest differs, and the bundle's checksums cover the rest.
 */
function offlineRelease(plan) {
  return plan.offline ? { ...plan.images, digests: null } : plan.images;
}

/**
 * A released image when the plan names a version — nothing of this checkout
 * is needed on the host then — or a build from the checkout otherwise.
 */
function imageOrBuild(plan, id, buildContext, dockerfile, args) {
  if (plan.images) return { image: imageRef(id, offlineRelease(plan)) };
  return { build: { context: buildContext, dockerfile, args } };
}

export function renderCompose(plan, buildContext) {
  const services = {};

  for (const { service, name, env, volume } of plan.services) {
    services[name] = {
      ...imageOrBuild(plan, service.id, buildContext, 'deploy/Dockerfile', { SERVICE: service.id }),
      restart: 'unless-stopped',
      // server/shutdown.ts lets running work finish for 25 seconds; Docker's 10 would cut it off.
      stop_grace_period: '30s',
      environment: env,
      // With the company's mail server, the company's own root (SMTP_CA_FILE=/certs/ca.crt)
      // may be what signed that server's certificate. That folder only: MAIL_CA_DIR.
      volumes: service.id === 'ps-03-notification-hub' && plan.mail === 'smtp' ? [`${volume}:/data`, `./${MAIL_CA_DIR}:/certs:ro`] : [`${volume}:/data`],
      ...FENCE,
      healthcheck: HEALTHCHECK(service.defaultPort, '/api/ready'),
      networks: ['platform'],
      ...(env.IDENTITY_URL ? { depends_on: ['ps01'] } : {}),
      // Browsers must never slow 0815 down (AI-AGENTS-BROWSER § 6): PS-13 gets
      // a hard ceiling of its own, and Chromium the shared memory it needs —
      // Docker's 64 MB default makes pages crash rather than slow.
      // Its /tmp stays on the container's disk rather than in memory: every
      // browser keeps its profile and downloads there until its session ends.
      ...(service.id === 'ps-13-browser'
        ? { mem_limit: `${browserMemoryMb(Number(env.BROWSER_MAX_SESSIONS ?? DEFAULT_BROWSERS))}m`, cpus: 1.5, shm_size: '1gb', read_only: false, tmpfs: [] }
        : {}),
      // PS-14 is the engine's only client, over a network of their own.
      ...(service.id === LOCAL_AI ? { networks: ['platform', 'local-ai'], depends_on: [...(env.IDENTITY_URL ? ['ps01'] : []), ENGINE_NAME] } : {}),
    };
  }

  if (plan.localModel) {
    // The engine runs the model, PS-14 decides what it may run. A container
    // of its own because the engine is a native program with its own release
    // cycle (no npm package could carry it), and so its memory ceiling is a
    // fence the kernel enforces rather than a number PS-14 hopes to respect.
    // On `local-ai` only: no module or other service can reach its API, which
    // has no authentication at all. Not internal — PS-14 has it download the
    // model from the engine's registry — and no port is published.
    services[ENGINE_NAME] = {
      image: plan.offline ? ENGINE_IMAGE : `${ENGINE_IMAGE}@${ENGINE_DIGEST}`,
      restart: 'unless-stopped',
      environment: {
        // One model in memory and one answer at a time: PS-14's queue orders
        // the callers, and a second model loaded beside the first is what
        // overruns the ceiling.
        OLLAMA_MAX_LOADED_MODELS: '1',
        OLLAMA_NUM_PARALLEL: '1',
      },
      volumes: [`${ENGINE_VOLUME}:/root/.ollama`],
      healthcheck: { test: ['CMD', 'ollama', 'list'], interval: '30s', timeout: '10s', retries: 3, start_period: '20s' },
      networks: ['local-ai'],
      mem_limit: `${plan.localModel.memoryMb}m`,
      cap_drop: ['ALL'],
      security_opt: ['no-new-privileges:true'],
      ...(plan.localModel.gpu
        ? { deploy: { resources: { reservations: { devices: [{ driver: 'nvidia', count: 'all', capabilities: ['gpu'] }] } } } }
        : {}),
    };
  }

  for (const { mod, subdomain, env, volume, sourceVolume, sourceSubdomain, peers } of plan.modules) {
    const dependsOn = [
      ...plan.services
        .filter(({ service }) => Object.values(env).includes(internalUrlOf(service)))
        .map(({ name }) => name),
      ...peers.map((peer) => peer.subdomain),
    ];
    const volumes = [`${volume}:/data`];
    if (sourceVolume) volumes.push(`${sourceVolume}:/source:ro`);
    // A module opening another module's database read-only refuses to boot
    // while the file is missing, and a fresh volume IS missing it — so wait
    // for the owning module to be healthy, which means it has created it.
    const depends = sourceSubdomain
      ? Object.fromEntries([
          ...dependsOn.map((name) => [name, { condition: 'service_started' }]),
          [sourceSubdomain, { condition: 'service_healthy' }],
        ])
      : dependsOn;
    services[subdomain] = {
      ...imageOrBuild(plan, mod.id, buildContext, 'deploy/module.Dockerfile', { MODULE: mod.id }),
      restart: 'unless-stopped',
      // server/shutdown.ts lets running work finish for 25 seconds; Docker's 10 would cut it off.
      stop_grace_period: '30s',
      environment: env,
      volumes,
      ...FENCE,
      healthcheck: HEALTHCHECK(mod.defaultPort, '/api/ready'),
      networks: ['platform'],
      ...(dependsOn.length > 0 || sourceSubdomain ? { depends_on: depends } : {}),
    };
  }

  const tls = plan.tls ?? 'acme';
  const caddyVolumes = ['./Caddyfile:/etc/caddy/Caddyfile:ro', 'caddy-data:/data', 'caddy-config:/config'];
  // The company's certificate, read-only: Caddy has no business changing it.
  if (tls === 'files') caddyVolumes.push(`./${CERT_DIR}:/certs:ro`);
  // Caddy's own authority in the stack folder, so a restore brings back the
  // root every device of the company already trusts (CADDY_CA_DIR).
  if (tls === 'internal') caddyVolumes.push(`./${CADDY_CA_DIR}:/data/caddy/pki/authorities/local`);
  const publish = (port) => (plan.bind ? `${plan.bind}:${port}:${port}` : `${port}:${port}`);
  services.caddy = {
    image: thirdPartyRef('caddy', { byTag: plan.offline }),
    restart: 'unless-stopped',
    ports: [publish(80), publish(443)],
    environment: {
      PLATFORM_DOMAIN: '${PLATFORM_DOMAIN}',
      ...(tls === 'acme' ? { ACME_EMAIL: '${ACME_EMAIL}' } : {}),
    },
    volumes: caddyVolumes,
    // Root, but only for the two ports below 1024 and to read what the
    // operator made private in the stack folder (certs/, mode 700).
    read_only: true,
    tmpfs: ['/tmp'],
    mem_limit: '512m',
    cap_drop: ['ALL'],
    cap_add: ['NET_BIND_SERVICE', 'DAC_OVERRIDE'],
    security_opt: ['no-new-privileges:true'],
    networks: ['platform'],
    depends_on: [...plan.services.map((s) => s.name), ...plan.modules.map((m) => m.subdomain)],
  };

  if (plan.needsTicker) {
    const urls = plan.tickTargets.map((s) => `${internalUrlOf(s)}/api/tick`).join(' ');
    services.ticker = {
      image: thirdPartyRef('curlimages/curl', { byTag: plan.offline }),
      restart: 'unless-stopped',
      environment: { SERVICE_TOKEN: '${STACK_TICKER_TOKEN}' },
      networks: ['platform'],
      depends_on: plan.tickTargets.map(composeNameOf),
      mem_limit: '64m',
      cap_drop: ['ALL'],
      entrypoint: ['/bin/sh', '-c'],
      // One loop per service, and an end to each call: in one loop, a service
      // that took the connection and never answered stopped everybody's clock,
      // and mail lay still because a workflow hung. The trap, because a shell
      // that is a container's first process ignores SIGTERM otherwise.
      command: [
        `trap 'exit 0' TERM INT\n` +
          `beat() { while true; do\n` +
          `  curl -fsS -m 300 -X POST "$$1" -H "X-Service-Token: $$SERVICE_TOKEN" >/dev/null || echo "tick failed: $$1"\n` +
          `  sleep 60\n` +
          `done; }\n` +
          `for url in ${urls}; do beat "$$url" & done\n` +
          `wait\n`,
      ],
    };
  }

  // ── Monitoring, behind a compose profile ───────────────────────────────
  // Opt-in (`--profile monitoring`) but generated for every stack, because
  // "nobody is watching" is not a state a customer deployment should be able
  // to reach by forgetting to set something up. Prometheus scrapes the
  // services' own /api/metrics; the modules expose no Prometheus metrics, so
  // their liveness is probed through blackbox-exporter against /api/ready —
  // the same endpoint the healthchecks use.
  services.prometheus = {
    image: thirdPartyRef('prom/prometheus', { byTag: plan.offline }),
    profiles: ['monitoring'],
    restart: 'unless-stopped',
    volumes: ['./monitoring:/etc/prometheus:ro', 'prometheus-data:/prometheus'],
    command: [
      '--config.file=/etc/prometheus/prometheus.yml',
      '--storage.tsdb.path=/prometheus',
      '--storage.tsdb.retention.time=30d',
    ],
    // For the SSH tunnel of the README, on this host alone. Not 9090: Cockpit has it on many servers.
    ports: ['127.0.0.1:19090:9090'],
    networks: ['platform'],
  };
  services.alertmanager = {
    image: thirdPartyRef('prom/alertmanager', { byTag: plan.offline }),
    profiles: ['monitoring'],
    restart: 'unless-stopped',
    volumes: ['./monitoring/alertmanager.yml:/etc/alertmanager/alertmanager.yml:ro', 'alertmanager-data:/alertmanager'],
    ports: ['127.0.0.1:19093:9093'],
    networks: ['platform'],
    // The `ops` token PS-03 accepts alerts with, written to a file at start —
    // never into alertmanager.yml, which is meant to be edited and shared.
    environment: { STACK_TOKEN: '${STACK_OPS_TOKEN}' },
    entrypoint: ['/bin/sh', '-c'],
    command: [
      'umask 077 && printf %s "$$STACK_TOKEN" > /alertmanager/stack-token && ' +
        'exec /bin/alertmanager --config.file=/etc/alertmanager/alertmanager.yml --storage.path=/alertmanager',
    ],
  };
  services.blackbox = {
    image: thirdPartyRef('prom/blackbox-exporter', { byTag: plan.offline }),
    profiles: ['monitoring'],
    restart: 'unless-stopped',
    volumes: ['./monitoring/blackbox.yml:/etc/blackbox_exporter/config.yml:ro'],
    networks: ['platform'],
  };

  // The host's disks, and the age of the last backup (backup.mjs leaves it in
  // monitoring/textfile). Nothing else of the host: no processes, no network,
  // and the file system read-only as the image's unprivileged user.
  services['node-exporter'] = {
    image: thirdPartyRef('prom/node-exporter', { byTag: plan.offline }),
    profiles: ['monitoring'],
    restart: 'unless-stopped',
    volumes: ['/:/host:ro,rslave', `./${TEXTFILE_DIR}:/textfile:ro`],
    command: [
      '--path.rootfs=/host',
      '--collector.disable-defaults',
      '--collector.filesystem',
      '--collector.textfile',
      '--collector.textfile.directory=/textfile',
    ],
    networks: ['platform'],
  };
  for (const [name, limit] of Object.entries({ prometheus: '1g', alertmanager: '256m', blackbox: '256m', 'node-exporter': '128m' })) {
    services[name].mem_limit = limit;
    services[name].cap_drop = ['ALL'];
  }

  // PS-13 shows whatever website an agent is sent to, so it gets a network of
  // its own: should a page ever break out of Chromium and past the service's
  // proxy, it finds those who drive the browser there, and not the services
  // that hold the company's data. On it: whoever is told BROWSER_URL, what
  // PS-13 itself is told to call, and what fronts or measures it.
  const browser = plan.services.find(({ service }) => service.id === 'ps-13-browser');
  if (browser) {
    const url = internalUrlOf(browser.service);
    const told = [...plan.services, ...plan.modules.map((m) => ({ name: m.subdomain, env: m.env }))].filter(({ env }) => env.BROWSER_URL === url).map(({ name }) => name);
    const calls = plan.services.filter(({ service, name }) => name !== browser.name && Object.values(browser.env).includes(internalUrlOf(service))).map(({ name }) => name);
    services[browser.name].networks = ['browser'];
    for (const name of new Set([...told, ...calls, 'caddy', 'prometheus'])) services[name].networks = [...services[name].networks, 'browser'];
  }

  const volumes = {};
  for (const { volume } of plan.services) volumes[volume] = {};
  for (const { volume } of plan.modules) volumes[volume] = {};
  // The downloaded weights: gigabytes, and fetched again by digest after a
  // loss, so no backup carries them (BACKUP-RESTORE.md).
  if (plan.localModel) volumes[ENGINE_VOLUME] = {};
  volumes['caddy-data'] = {};
  volumes['caddy-config'] = {};
  volumes['prometheus-data'] = {};
  volumes['alertmanager-data'] = {};

  // Every container, ours or not: a bounded log, and no program that gains
  // rights its container did not start with.
  for (const service of Object.values(services)) {
    service.logging = LOGGING;
    service.security_opt ??= ['no-new-privileges:true'];
    if (service.tmpfs?.length === 0) delete service.tmpfs;
    if (service.read_only === false) delete service.read_only;
  }

  // Offline, a missing image is an error at once rather than a pull that
  // hangs on a network that is not there.
  if (plan.offline) for (const service of Object.values(services)) if (service.image) service.pull_policy = 'never';

  return toYaml(
    {
      name: `0815-${plan.customer}`,
      services,
      networks: { platform: {}, ...(plan.localModel ? { 'local-ai': {} } : {}), ...(browser ? { browser: {} } : {}) },
      volumes,
    },
    {
      header: [
        `GENERATED by deploy/provision.mjs on ${plan.generatedAt} — do not hand-edit.`,
        `Re-run the generator to change the selection; edit .env for values.`,
        '',
        `Customer: ${plan.customer}    Domain: ${plan.domain}`,
        `Modules:  ${plan.modules.map((m) => m.mod.id).join(', ')}`,
        `Services: ${plan.services.map((s) => s.service.n).join(', ')}${plan.needsTicker ? ' (+ ticker)' : ''}`,
        '',
        'One stack per customer — see docs/DEPLOYMENT-MODEL.md. Every container runs',
        'NODE_ENV=production, so its boot guard refuses to start on a default secret.',
      ],
    },
  );
}

// ── Monitoring ───────────────────────────────────────────────────────────────

/**
 * Alert rules that are only emitted when the stack contains the service that
 * exports the metric. A rule on a metric nobody publishes never fires, which
 * looks like health and is really silence — so the rules are derived from the
 * selection, and `deploy/test/monitoring.test.ts` checks every metric named
 * here against that service's source.
 */
const ALERT_RULES = [
  {
    service: 'ps-07-audit-log',
    metric: 'audit_chain_valid',
    name: 'AuditChainBroken',
    expr: 'audit_chain_valid == 0',
    for: '1m',
    severity: 'critical',
    summary: 'PS-07 audit chain does not verify',
    description:
      'The hash chain over the audit log is broken: an event was altered or removed, or the database is damaged. Check GET /api/verify and the last backup.',
  },
  {
    service: 'ps-01-identity',
    metric: 'identity_throttled_accounts',
    name: 'IdentityPasswordSpray',
    expr: 'identity_throttled_accounts > 5',
    for: '10m',
    severity: 'critical',
    summary: 'PS-01 is throttling many accounts at once',
    description:
      'More than five accounts are past the failed-login backoff at the same time. One account is somebody mistyping; a dozen together is a password spray, which the per-IP rate limit cannot see because the guesses come from many addresses. Check GET /api/export for the addresses involved and the auth_events trail.',
  },
  {
    service: 'ps-03-notification-hub',
    metric: 'notification_queued_messages',
    name: 'NotificationQueueNotDraining',
    expr: 'notification_queued_messages > 0',
    for: '15m',
    severity: 'critical',
    summary: 'PS-03 has messages queued but not sending',
    description:
      'Messages have been waiting a quarter of an hour. The ticker drives sending, so this usually means the ticker container is gone — mail is silently not going out.',
  },
  {
    service: 'ps-03-notification-hub',
    metric: 'notification_dead_messages',
    name: 'NotificationDeadLetters',
    expr: 'increase(notification_dead_messages[1h]) > 0',
    for: '5m',
    severity: 'warning',
    summary: 'PS-03 gave up on a message',
    description: 'A message exhausted its retries. Someone did not get their invoice or notification.',
  },
  {
    service: 'ps-02-workflow-engine',
    metric: 'workflow_due_deliveries',
    name: 'WebhookDeliveriesNotDraining',
    expr: 'workflow_due_deliveries > 0',
    for: '15m',
    severity: 'warning',
    summary: 'PS-02 webhook deliveries are not being dispatched',
    description: 'Deliveries are due and not going out — the ticker is the usual cause.',
  },
  {
    service: 'ps-02-workflow-engine',
    metric: 'workflow_dead_deliveries',
    name: 'WebhookDeadLetters',
    expr: 'increase(workflow_dead_deliveries[1h]) > 0',
    for: '5m',
    severity: 'warning',
    summary: 'PS-02 gave up on a webhook delivery',
    description:
      'A subscription exhausted its retries, or its target was refused by the egress policy. Check last_error on GET /api/deliveries.',
  },
  {
    service: 'ps-08-payments',
    metric: 'payments_processing_intents',
    name: 'PaymentsStuckProcessing',
    expr: 'payments_processing_intents > 0',
    for: '30m',
    severity: 'warning',
    summary: 'PS-08 has payments stuck in processing',
    description: 'PS-08 has not been able to ask the payment provider about open payments: check `docker compose logs ps08`, the Stripe key and the way out to api.stripe.com. On the mock provider it means the ticker is gone.',
  },
  {
    service: 'ps-12-banking',
    metric: 'banking_orders_failed',
    name: 'BankingOrdersUnknown',
    expr: 'banking_orders_failed > 0',
    for: '5m',
    severity: 'critical',
    summary: 'PS-12 has payments whose outcome is UNKNOWN',
    description:
      'The conversation with the bank broke after the file may have reached it. Nobody knows whether the money moved, and only a human asking the bank can settle it — check GET /api/orders and the stored exchange for each.',
  },
  {
    service: 'ps-12-banking',
    metric: 'banking_chain_valid',
    name: 'BankingChainBroken',
    expr: 'banking_chain_valid == 0',
    for: '1m',
    severity: 'critical',
    summary: 'PS-12 audit chain does not hold',
    description:
      'The hash chain over this service\'s own payment history no longer verifies. Note the gauge runs the LINKS-ONLY pass, so this fired without even re-reading the records: run GET /api/audit/chain for the full verdict.',
  },
  {
    service: 'ps-13-browser',
    metric: 'ps13_open_sessions',
    name: 'BrowsersAllBusy',
    expr: 'ps13_open_sessions >= ps13_max_sessions',
    for: '30m',
    severity: 'warning',
    summary: 'PS-13 has had every browser busy for half an hour',
    description:
      'Agent runs that want a browser are being refused (429) until one closes. Either runs are waiting long on their people, or BROWSER_MAX_SESSIONS is too low for this stack — re-provision with a higher --browsers only if the host has the memory (about 400 MB per browser, docs/SERVER-SIZING.md).',
  },
  {
    service: 'ps-14-local-models',
    metric: 'ps14_waiting_interactive',
    name: 'LocalModelsQueueFull',
    expr: 'ps14_waiting_interactive + ps14_waiting_background >= ps14_max_waiting',
    for: '10m',
    severity: 'warning',
    summary: 'PS-14 is refusing calls: its queue has been full for ten minutes',
    description:
      'Every waiting place is taken, so new AI calls get 429 and PS-04 falls back to the next model of the class, if there is one. The server computes answers more slowly than they are asked for: move background work (agent schedules) to the night, pick a smaller model, or give the engine a GPU (docs/LOCAL-AI.md).',
  },
  {
    service: 'ps-14-local-models',
    metric: 'ps14_waiting_interactive',
    name: 'LocalModelsPeopleWaiting',
    expr: 'ps14_waiting_interactive > 0',
    for: '15m',
    severity: 'warning',
    summary: 'People have been waiting on PS-14 for a quarter of an hour',
    description:
      'Calls a person waits on have been queued without a break. One model answers one call at a time; at this load a person waits minutes for each answer. Check GET /local-ai/api/usage for who calls how much.',
  },
  {
    service: 'ps-05-integration-hub',
    metric: 'integration_failed_sync_jobs',
    name: 'IntegrationSyncFailing',
    expr: 'increase(integration_failed_sync_jobs[1h]) > 0',
    for: '5m',
    severity: 'warning',
    summary: 'PS-05 sync jobs are failing',
    description: 'A third-party sync failed — expired credentials are the usual reason.',
  },
];

/**
 * How long before its end a certificate is worth a message: when whoever or
 * whatever renews it is late, and early enough to do something about it.
 * `files` is renewed by a person. Let's Encrypt certificates are renewed by
 * Caddy with a third of their life left, so ten days means it has been failing
 * for a while. Caddy's own live twelve hours and are renewed with four left.
 */
const CERT_WARNING = {
  acme: { seconds: 10 * 86_400, text: 'Caddy should have renewed it long ago: check `docker compose logs caddy`, that port 80 and 443 are reachable from the internet, and the DNS records.' },
  files: { seconds: 21 * 86_400, text: 'Nobody renews it but the company: put the new certificate and key into certs/, re-run the check (README.md), then `docker compose restart caddy`.' },
  internal: { seconds: 3_600, text: 'Caddy signs these itself every few hours and has stopped: check `docker compose logs caddy` and that certs/caddy-ca/ is writable.' },
};

/** Rules every stack gets, whatever it contains. */
const baseRules = (plan) => `      - alert: ContainerDown
        expr: up{job="platform-services"} == 0
        for: 3m
        labels: { severity: critical }
        annotations:
          summary: "{{ $labels.instance }} is not answering Prometheus"
          description: "The container is down, or its port is unreachable from the monitoring network."

      - alert: NotReady
        expr: probe_success{job="readiness"} == 0
        for: 3m
        labels: { severity: critical }
        annotations:
          summary: "{{ $labels.instance }} is not ready"
          description: "/api/ready did not answer 200. A module or service is down, or its schema migrations have not finished."

      - alert: ServerErrors
        expr: sum by (service) (rate(http_requests_total{status=~"5.."}[5m])) > 0
        for: 10m
        labels: { severity: warning }
        annotations:
          summary: "{{ $labels.service }} is returning 5xx"
          description: "Requests have been failing for ten minutes. Check the container's logs — every request is logged as one JSON line with a request id."

      - alert: NotServedOverHttps
        expr: probe_success{job="certificates"} == 0
        for: 10m
        labels: { severity: critical }
        annotations:
          summary: "{{ $labels.instance }} is not reachable through Caddy"
          description: "The containers may well be healthy: Caddy is down, or it has no certificate for this name. Check the caddy container's logs."

      - alert: CertificateExpiring
        expr: probe_ssl_earliest_cert_expiry{job="certificates"} - time() < ${CERT_WARNING[plan.tls ?? 'acme'].seconds}
        for: 15m
        labels: { severity: critical }
        annotations:
          summary: "The certificate of {{ $labels.instance }} is about to expire"
          description: "Every browser refuses the stack once it has. ${CERT_WARNING[plan.tls ?? 'acme'].text}"

      - alert: DiskFillingUp
        expr: node_filesystem_avail_bytes{fstype!~"tmpfs|overlay|squashfs|ramfs|iso9660"} / node_filesystem_size_bytes < 0.15
        for: 30m
        labels: { severity: warning }
        annotations:
          summary: "Less than 15 % free on {{ $labels.mountpoint }}"
          description: "When it is full, no database of the stack can write any more and the backup fails with it. Look at old images (docker image prune) and restore-* folders first."

      - alert: DiskAlmostFull
        expr: node_filesystem_avail_bytes{fstype!~"tmpfs|overlay|squashfs|ramfs|iso9660"} / node_filesystem_size_bytes < 0.05
        for: 5m
        labels: { severity: critical }
        annotations:
          summary: "Less than 5 % free on {{ $labels.mountpoint }}"
          description: "The databases stop writing when it is full. Make room now."

      - alert: BackupOverdue
        expr: time() - stack_backup_last_success_timestamp_seconds > 129600
        for: 15m
        labels: { severity: critical }
        annotations:
          summary: "No successful backup for more than 36 hours"
          description: "The nightly run failed or did not run at all. Check backup-status.json and backup.log in the stack folder, and the cron line."

      - alert: BackupNeverRan
        expr: absent(stack_backup_last_success_timestamp_seconds)
        for: 2160m
        labels: { severity: critical }
        annotations:
          summary: "This stack has never been backed up"
          description: "Set a target (README.md, Backups) and the nightly cron line. Until then a broken disk takes everything with it."`;

export function renderPrometheus(plan) {
  const scrape = plan.services.map(({ name, service }) => `${name}:${service.defaultPort}`);
  const probes = [
    ...plan.services.map(({ name, service }) => `http://${name}:${service.defaultPort}/api/ready`),
    ...plan.modules.map(({ subdomain, mod }) => `http://${subdomain}:${mod.defaultPort}/api/ready`),
  ];
  // Every name a browser asks for, each with a certificate of its own.
  const names = [
    ...plan.modules.map(({ url }) => `${url}/api/ready`),
    ...plan.services.slice(0, 1).map(({ service }) => `https://${plan.domain}${service.routePrefix}/api/ready`),
  ];
  return `# GENERATED by deploy/provision.mjs on ${plan.generatedAt} — do not hand-edit.
#
# What is asked, and by which way:
#   platform-services — the services publish Prometheus metrics themselves
#                       (request counters plus domain gauges: queue depths,
#                       dead letters, the audit chain verdict).
#   readiness         — the modules publish no Prometheus metrics, so their
#                       health is probed through blackbox-exporter against the
#                       same /api/ready the container healthcheck uses.
#   certificates      — the same question the way a browser asks it: through
#                       Caddy, under the public name, for the certificate's
#                       end. Asked of the caddy container itself, because the
#                       public address may not be reachable from inside.
#   host              — the server's disks and the age of the last backup.
global:
  scrape_interval: 30s
  evaluation_interval: 30s

rule_files:
  - alerts.yml

alerting:
  alertmanagers:
    - static_configs:
        - targets: ['alertmanager:9093']

scrape_configs:
  - job_name: platform-services
    metrics_path: /api/metrics
    static_configs:
      - targets:
${scrape.map((t) => `          - '${t}'`).join('\n')}

  - job_name: readiness
    metrics_path: /probe
    params:
      module: [http_2xx]
    static_configs:
      - targets:
${probes.map((t) => `          - '${t}'`).join('\n')}
    relabel_configs:
      - source_labels: [__address__]
        target_label: __param_target
      - source_labels: [__param_target]
        target_label: instance
      - target_label: __address__
        replacement: blackbox:9115

  - job_name: certificates
    metrics_path: /probe
    scrape_interval: 5m
    params:
      module: [https_name]
    static_configs:
      - targets:
${names.map((t) => `          - '${t}'`).join('\n')}
    relabel_configs:
      - source_labels: [__address__]
        target_label: instance
      - source_labels: [__address__]
        regex: 'https://([^/]+)/.*'
        target_label: __param_hostname
      - source_labels: [__address__]
        regex: 'https://[^/]+(/.*)'
        target_label: __param_target
        replacement: 'https://caddy$1'
      - target_label: __address__
        replacement: blackbox:9115

  - job_name: host
    static_configs:
      - targets:
          - 'node-exporter:9100'
`;
}

export function renderAlerts(plan) {
  const selected = new Set(plan.services.map((s) => s.service.id));
  const rules = ALERT_RULES.filter((rule) => selected.has(rule.service));
  const rendered = rules
    .map(
      (rule) => `
      - alert: ${rule.name}
        expr: ${rule.expr}
        for: ${rule.for}
        labels: { severity: ${rule.severity} }
        annotations:
          summary: "${rule.summary}"
          description: "${rule.description}"`,
    )
    .join('\n');

  return `# GENERATED by deploy/provision.mjs on ${plan.generatedAt} — do not hand-edit.
#
# Only rules whose service is in THIS stack are emitted: a rule watching a
# metric nobody publishes never fires, and silence that looks like health is
# worse than no rule at all.
groups:
  - name: platform
    rules:
${baseRules(plan)}${rendered}
`;
}

export function renderAlertmanager(plan) {
  return `# GENERATED by deploy/provision.mjs on ${plan.generatedAt}.
#
# Fill in a receiver — this is the one file here you are expected to edit.
#
# Deliberately NOT routed through PS-03, the stack's own notification service:
# an alerting path that runs through the system it is watching goes quiet
# exactly when it is needed. Use your mail provider, or a webhook into
# whatever you already carry a pager on.
route:
  receiver: operator
  group_by: ['alertname']
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 12h
${plan.services.some((s) => s.service.id === 'ps-03-notification-hub') ? `  # ALSO to the administrators' phones through PS-03 (its ops recipients are
  # set in a shell's Account → Administration). In addition, never instead:
  # \`continue: true\` keeps the operator receiver above the primary path.
  routes:
    - receiver: phones
      continue: true
` : ''}
receivers:
${plan.services.some((s) => s.service.id === 'ps-03-notification-hub') ? `  - name: phones
    webhook_configs:
      - url: ${internalUrlOf(plan.services.find((s) => s.service.id === 'ps-03-notification-hub').service)}/api/alerts/alertmanager
        send_resolved: true
        http_config:
          authorization:
            type: Bearer
            credentials_file: /alertmanager/stack-token
` : ''}  - name: operator
    # Replace with a real target. Examples:
    #
    # email_configs:
    #   - to: ops@${plan.domain}
    #     from: alerts@${plan.domain}
    #     smarthost: smtp.example.com:587
    #     auth_username: alerts@${plan.domain}
    #     auth_password: ${PLACEHOLDER}
    #
    # webhook_configs:
    #   - url: https://hooks.example.com/${plan.customer}-alerts
    webhook_configs:
      - url: http://${PLACEHOLDER}
`;
}

export function renderBlackbox(plan) {
  return `# GENERATED by deploy/provision.mjs on ${plan.generatedAt} — do not hand-edit.
#
# http_2xx: does /api/ready answer 200? That is what "this module is usable"
# means here — the endpoint reports 503 while schema migrations are pending.
# https_name: the same through Caddy. The certificate is not checked against a
# trust store (the company's own authority is in none here): what matters is
# when it ends, and that must still be reported once it has.
modules:
  http_2xx:
    prober: http
    timeout: 10s
    http:
      valid_status_codes: [200]
      preferred_ip_protocol: ip4
  https_name:
    prober: http
    timeout: 10s
    http:
      valid_status_codes: [200]
      preferred_ip_protocol: ip4
      fail_if_not_ssl: true
      tls_config:
        insecure_skip_verify: true
`;
}

export function renderEnv(plan) {
  const lines = [
    `# GENERATED by deploy/provision.mjs on ${plan.generatedAt}.`,
    `# Secrets for the "${plan.customer}" stack — freshly generated, unique to it.`,
    '#',
    "# This file is the stack's key material. Keep it out of version control. The",
    '# archives of backup.mjs hold a copy; without one, losing it ends every session',
    '# and machine token — and for good what was encrypted with the keys in here:',
    '# the bank keys of PS-12 (a new subscriber with the bank), the credentials of',
    '# the connectors in PS-05 and of the model providers in PS-04.',
    '',
    '# ── Customer settings ────────────────────────────────────────────────',
  ];
  for (const [name, value] of Object.entries(plan.settings)) {
    const hint = value === PLACEHOLDER ? PLACEHOLDER_HINTS[name] : undefined;
    if (hint) lines.push(`# ${hint}`);
    const kept = RETENTION_SETTINGS.find((r) => r.name === name);
    if (kept) lines.push(`# days to keep ${kept.what}`);
    lines.push(`${name}=${formatEnvValue(name, value)}`);
  }

  const machine = Object.keys(plan.secrets).filter((name) => name.endsWith('_PLATFORM_SERVICE_TOKEN') || name.startsWith('STACK_'));
  lines.push(
    '',
    '# ── Machine tokens (caller → service) ────────────────────────────────',
    '# One per caller, never shared: each service accepts exactly the callers in',
    '# its SERVICE_CALLERS (docker-compose.yml), each with only the scopes the',
    '# registry grants it. Rotate one by replacing it here and restarting the',
    '# stack; nothing else holds it.',
    ...machine.map((name) => `${name}=${plan.secrets[name]}`),
  );
  // Every token a module is asked with, by its hash: the modules' own, and the
  // operator's, whose token stands with the machine tokens above.
  const asking = [...new Set([...planPeers(plan.modules.map(({ mod }) => mod)).values()].flat().map(({ tokenVar }) => tokenVar))];
  const hashOf = (name) => `${name}_SHA256=${createHash('sha256').update(plan.secrets[name]).digest('hex')}`;
  if (asking.length > 0) {
    lines.push(
      '',
      '# ── Who may ask a module (summaries, transfers, sign-in, a person\u2019s data) ─',
      '# One token per calling module, and the operator\u2019s from above. Whom it asks',
      '# holds only the SHA-256 and what the caller may ask for (PEER_CALLERS in',
      '# docker-compose.yml). To rotate one, replace the token and its _SHA256 line',
      '# and restart: printf %s "$TOKEN" | sha256sum',
      ...asking.flatMap((name) => (name.startsWith('STACK_') ? [hashOf(name)] : [`${name}=${plan.secrets[name]}`, hashOf(name)])),
    );
  }

  for (const { service, prefix } of plan.services) {
    if (service.secrets.length === 0) continue;
    lines.push('', `# ── ${service.n} ${service.label} ──`);
    for (const name of service.secrets) lines.push(`${prefix}${name}=${plan.secrets[`${prefix}${name}`]}`);
  }
  for (const { mod, prefix } of plan.modules) {
    if (mod.env.secrets.length === 0) continue;
    lines.push('', `# ── ${mod.n} ${mod.title} ──`);
    for (const name of mod.env.secrets) lines.push(`${prefix}${name}=${plan.secrets[`${prefix}${name}`]}`);
  }

  const extras = Object.entries(plan.extras ?? {});
  if (extras.length > 0) {
    lines.push(
      '',
      '# ── Not used by this selection, kept ─────────────────────────────────',
      '# Keys of services and modules that are not in the stack now — their volumes',
      '# still hold data only these keys open — and lines you added yourself.',
      '# Remove one only together with the data it belongs to.',
      ...extras.map(([name, value]) => `${name}=${value}`),
    );
  }

  if (plan.placeholders.length > 0) {
    lines.push(
      '',
      `# ── ${PLACEHOLDER}: ${plan.placeholders.length} value(s) above still need you ──`,
      `# ${plan.placeholders.join(', ')}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * What of a service the outside has to reach, whoever may administer it
 * (--admin-from): people sign in at PS-01; PS-05 and PS-08 are called back by
 * other companies' servers and by a browser returning from them. Nobody out
 * there needs the rest — modules talk to services inside.
 */
export const PUBLIC_PATHS = {
  'ps-01-identity': '*',
  'ps-05-integration-hub': '/oauth/* /api/webhooks/*',
  'ps-08-payments': '/api/webhooks/*',
};

export function renderCaddyfile(plan) {
  const tls = plan.tls ?? 'acme';
  const about = {
    acme: [
      '# Caddy terminates TLS and provisions certificates from Let\u2019s Encrypt for',
      '# every name below; DNS for the platform domain AND each module subdomain',
      '# must point at this host, reachable from the internet, before the first start.',
    ],
    files: [
      '# Caddy terminates TLS with the company\u2019s own certificate (certs/site.crt and',
      '# certs/site.key), which must cover every name below. Renewing it is the',
      '# IT\u2019s: replace both files, then `docker compose restart caddy`.',
    ],
    internal: [
      '# Caddy terminates TLS with certificates from its OWN authority, kept in',
      '# certs/caddy-ca/. Every device must trust certs/caddy-ca/root.crt (see',
      '# README.md, "In the company network"); Caddy renews the rest itself.',
    ],
  }[tls];
  const global = {
    acme: ['\temail {$ACME_EMAIL}'],
    files: [],
    // Inside a container there is no system trust store worth installing into.
    internal: ['\tskip_install_trust'],
  }[tls];
  const siteTls = { acme: [], files: ['\ttls /certs/site.crt /certs/site.key'], internal: ['\ttls internal'] }[tls];
  const lines = [
    `# GENERATED by deploy/provision.mjs on ${plan.generatedAt} — do not hand-edit.`,
    '#',
    ...about,
    '',
    ...(global.length > 0 ? ['{', ...global, '}', ''] : []),
  ];

  for (const { mod, subdomain } of plan.modules) {
    lines.push(
      `# ${mod.n} ${mod.title}`,
      `${subdomain}.{$PLATFORM_DOMAIN} {`,
      ...siteTls,
      // A list of a few hundred projects is half a megabyte of JSON, and 25 KB
      // of it in transit. Modules only: there a page of another site cannot ask
      // with the person's cookie (SameSite=Lax), so the length of an answer
      // tells it nothing (BREACH); the sign-in pages below go out as they are.
      '\tencode zstd gzip',
      `\treverse_proxy ${subdomain}:${mod.defaultPort}`,
      '}',
      '',
    );
  }

  lines.push('# Platform Services, on subpaths of the bare domain.', '{$PLATFORM_DOMAIN} {', ...siteTls);
  for (const { service, name } of plan.services) {
    lines.push(
      `\thandle_path ${service.routePrefix}/* {`,
      // Prometheus and the ticker ask inside; from outside, how many payments
      // failed is nobody's business. With /*, as the service reads a trailing slash too.
      '\t\t@inside path /api/metrics /api/metrics/* /api/tick /api/tick/*',
      '\t\trespond @inside 404',
      ...(plan.adminFrom?.length && PUBLIC_PATHS[service.id] !== '*'
        ? [
            '\t\t@elsewhere {',
            ...(PUBLIC_PATHS[service.id] ? [`\t\t\tnot path ${PUBLIC_PATHS[service.id]}`] : []),
            `\t\t\tnot remote_ip ${plan.adminFrom.join(' ')}`,
            '\t\t}',
            '\t\trespond @elsewhere "This address is open to the company\u2019s administration only." 403',
          ]
        : []),
      `\t\treverse_proxy ${name}:${service.defaultPort}`,
      '\t}',
    );
  }
  lines.push(`\trespond "0815software platform — ${plan.customer}" 200`, '}', '');
  return lines.join('\n');
}

export function renderManifest(plan) {
  return `${JSON.stringify(
    {
      generator: 'deploy/provision.mjs',
      generatedAt: plan.generatedAt,
      registrySchemaVersion: schemaVersion,
      customer: plan.customer,
      domain: plan.domain,
      identityOrg: plan.org,
      allServices: plan.allServices,
      localModel: plan.localModel,
      network: plan.network ?? 'public',
      offline: plan.offline === true,
      tls: plan.tls ?? 'acme',
      bind: plan.bind ?? null,
      adminFrom: plan.adminFrom ?? null,
      mail: plan.mail ?? 'none',
      language: plan.language,
      browsers: Number(plan.services.find(({ service }) => service.id === 'ps-13-browser')?.env.BROWSER_MAX_SESSIONS ?? 0) || null,
      images: plan.images,
      ticker: plan.needsTicker,
      modules: plan.modules.map(({ mod, subdomain, url, sourceOf, sourceViewsOnly, peers }) => ({
        id: mod.id,
        n: mod.n,
        label: mod.label,
        subdomain,
        url,
        port: mod.defaultPort,
        supportsSso: mod.constraints.supportsSso,
        sourceDb: sourceOf,
        sourceViewsOnly,
        peers: peers.map((peer) => ({ id: peer.id, urlEnv: peer.urlEnv })),
      })),
      services: plan.services.map(({ service, name }) => ({
        id: service.id,
        n: service.n,
        composeName: name,
        port: service.defaultPort,
        routePrefix: service.routePrefix,
        internalUrl: internalUrlOf(service),
        tickDriven: service.tickDriven,
      })),
      placeholders: plan.placeholders,
    },
    null,
    2,
  )}\n`;
}

/**
 * How browsers reach the stack and why they trust it — the part of the README
 * that differs between the internet and the company network.
 */
/** How the stack's mail leaves it — or that it does not. */
/** The outbound list for this stack only: its services, its certificate, its mail. */
export function egressOf(plan) {
  const rows = [];
  if ((plan.tls ?? 'acme') === 'acme') rows.push({ who: 'Caddy', hosts: ['acme-v02.api.letsencrypt.org'], when: 'certificates, on first start and every ~60 days' });
  if (plan.images && !plan.offline) rows.push({ who: 'Docker', hosts: [plan.images.registry.split('/')[0]], when: 'pulling the release images on install and update' });
  for (const { service } of plan.services) {
    for (const entry of EGRESS[service.id] ?? []) {
      // The mail transport is chosen for the stack: list the one it has.
      if (entry.hosts.includes('api.resend.com') && plan.mail !== 'resend') continue;
      // Offline, the model comes in the bundle and nothing is downloaded.
      if (service.id === 'ps-14-local-models' && (!plan.localModel || plan.offline)) continue;
      rows.push({ who: service.id.toUpperCase().replace(/^PS-(\d+).*/, 'PS-$1'), ...entry });
    }
  }
  return rows;
}

function renderEgress(plan) {
  const rows = egressOf(plan);
  const internal = (plan.network ?? 'public') === 'internal';
  const lines = rows.map(({ who, hosts, when }) => `| ${who} | ${hosts.length > 0 ? hosts.map((h) => `\`${h}\``).join(', ') : '—'} | ${when} |`).join('\n');
  const mail = plan.mail === 'smtp' ? '\nMail goes to `SMTP_HOST` — inside the company network when the server is there.\n' : '';
  return `## What leaves the network

${internal ? 'Nothing below is needed for the modules to work: each line is a feature that is\noff until someone configures it. Open a host in the firewall only for a feature\nthe company wants; refused, that feature reports the error and nothing else stops.' : 'Each line is a feature that is off until someone configures it.'}
A named host is reached over HTTPS on port 443; a line without one goes where its
configuration points (an IMAP mailbox on 993, a bank's EBICS server, a webhook).

| Who | Hosts | When |
| --- | --- | --- |
${lines}
${mail}
Details: \`docs/NETWORK.md\` in the repository.

`;
}

function renderOfflineBringUp(plan) {
  const images = plan.images;
  return `This stack is installed **without internet**: the ${images.version} release
images${plan.localModel ? ' and the local model' : ''} come from a bundle, and compose never pulls (\`pull_policy: never\`).
A missing image stops \`docker compose up\` with an error instead of a download
that waits for a network which is not there.

On a machine **with** internet and Docker, from a checkout of the repository
and a copy of this folder:

\`\`\`sh
docker login ${images.registry.split('/')[0]}
node deploy/bundle.mjs create --stack <this folder> --out bundle
\`\`\`

It pulls every image this stack names${images.digests ? ' (refusing one whose digest differs from the pinned release)' : ''},
${plan.localModel ? `downloads the model (${plan.localModel.id}) and checks it against PS-14's catalogue, ` : ''}and writes
\`bundle/\` with \`SHA256SUMS\` and \`load.sh\`. Carry \`bundle/\` here (USB disk, file
share) next to this README, then on this host — which needs Docker and nothing else:

\`\`\`sh
./bundle/load.sh .           # checksums, docker load, every image present?${plan.localModel ? ' model into its volume' : ''}
docker compose up -d
docker compose ps            # every container should become healthy
\`\`\`

\`load.sh\` refuses a bundle whose checksums do not match and changes nothing
then. The bundle is not part of the backup — keep it until the next update.`;
}

function renderLanguage(plan) {
  const name = (code) => languages.find((l) => l.code === code).name;
  return `## Language

What this stack writes to people by itself — notifications, mails, documents —
is in **${name(plan.language)}**. To change it, re-run the generator with \`--language\`
(${languages.map((l) => `\`${l.code}\` ${l.name}`).join(', ')}) and \`--force --keep-secrets\`. On the screens everybody
chooses their own language.

`;
}

function renderMail(plan) {
  if (!plan.services.some(({ service }) => service.id === 'ps-03-notification-hub')) return '';
  const mail = plan.mail ?? 'none';
  if (mail === 'none') {
    return `## Email

**Nothing is sent.** This stack was generated without \`--mail\`, so PS-03 logs every
mail (invoices, reminders, sign-in codes) instead of sending it. Re-run the
generator with \`--mail smtp\` (the company's own mail server) or \`--mail resend\`
and \`--force --keep-secrets\`.

`;
  }
  if (mail === 'resend') {
    return `## Email

Mail goes out through the Resend API: \`RESEND_API_KEY\` and \`MAIL_FROM\` in \`.env\`.
The sender's domain must be verified in that Resend account. PS-03 reaches
\`api.resend.com\` on port 443 — in a company network that host must be let out.

`;
  }
  return `## Email

Mail goes out through the company's own mail server (PS-03, \`SMTP_*\` in \`.env\`):

- \`SMTP_HOST\` — the server, e.g. \`mail.firma.internal\`;
- \`SMTP_SECURE\` — \`starttls\` (port 587, refused when the server does not offer
  it), \`tls\` (465) or \`none\` (an internal relay, only with
  \`SMTP_ALLOW_PLAINTEXT=true\`); \`SMTP_PORT\` only when it is not the usual one;
- \`SMTP_USER\` / \`SMTP_PASSWORD\` — both, or neither for a relay that knows this
  host by its address (Exchange: a receive connector for it);
- \`MAIL_FROM\` — the sender, e.g. \`Firma GmbH <rechnung@firma.de>\`: an address
  the server lets this account send as;
- \`SMTP_CA_FILE=/certs/ca.crt\` — when the company's own authority signed the
  mail server's certificate: put its root into \`${MAIL_CA_FILE}\`, readable for
  everyone (\`chmod 644\`). PS-03 sees that one folder, none of the private keys
  beside it.

PS-03 refuses to start on a half configuration, so a mistake shows in
\`docker compose logs ps03\` at once rather than as invoices that never arrive.
A mail the server rejects for good (an unknown recipient) is marked dead with
the server's reason; one it defers is tried again.

`;
}

function renderPayments(plan) {
  const ps08 = plan.services.find(({ service }) => service.id === 'ps-08-payments');
  if (!ps08) return '';
  return `## Online payments

Until \`STRIPE_SECRET_KEY\` is set in \`.env\`, PS-08 runs on its **mock provider**:
payments settle by themselves and no money moves. For real ones:

1. In the Stripe dashboard switch on the payment methods customers may use, and
   copy the secret key (\`sk_live_…\`, or \`sk_test_…\` to try it) to \`STRIPE_SECRET_KEY\`.
2. Add a webhook endpoint \`https://${plan.domain}${ps08.service.routePrefix}/api/webhooks/stripe\` for
   \`checkout.session.completed\`, \`checkout.session.async_payment_succeeded\`,
   \`checkout.session.async_payment_failed\`, \`checkout.session.expired\`,
   \`payment_intent.succeeded\`, \`refund.created\`, \`refund.updated\`, \`refund.failed\`, and
   copy its signing secret (\`whsec_…\`) to \`WEBHOOK_SECRET_STRIPE\`.
3. \`docker compose up -d\`. PS-08 needs the way out to \`api.stripe.com\`.

Without the webhook — in a company network Stripe cannot reach this host — leave
\`WEBHOOK_SECRET_STRIPE\` blank: the ticker asks Stripe about open payments every
minute. Only refunds made by hand in the Stripe dashboard then go unnoticed;
make them here instead.

`;
}

function renderReach(plan) {
  const tls = plan.tls ?? 'acme';
  const names = hostNamesOf(plan);
  const host = plan.bind ?? '<this host>';
  const records = names.map((name) => `${name}.  A  ${host}`).join('\n');
  const bound = plan.bind
    ? `Ports 80 and 443 are published on \`${plan.bind}\` only, not on every address of the host.`
    : '';
  if (tls === 'acme') {
    return `Point DNS at this host for \`${plan.domain}\` and for every module subdomain
above; Caddy provisions the certificates on first start. Let\u2019s Encrypt checks
each name from the internet, so ports 80 and 443 must be reachable from there.${bound ? `\n${bound}` : ''}`;
  }
  const internal = (plan.network ?? 'public') === 'internal';
  const lines = [
    `## ${internal ? 'In the company network' : 'Certificates'}`,
    '',
    internal
      ? `This stack is meant for the company network only: nothing needs to come in
from the internet, and nothing should — leave ports 80 and 443 closed at the
firewall towards the outside. ${bound}`.trim()
      : bound,
    '',
    `**Names.** Every name below must resolve to this host${internal ? ' in the company\u2019s own DNS (the Active Directory DNS server, or the router)' : ''}. One wildcard
record \`*.${plan.domain}\` plus \`${plan.domain}\` itself covers every module, also
those added later.${isPrivateName(plan.domain) && plan.domain.endsWith('.local') ? `

> \`.local\` is also multicast DNS: Apple devices, many Linux desktops and
> Android ask the local network instead of the DNS server and may not find
> these names. A name under a domain of the company (\`erp.firma.de\`), or
> under \`.internal\`, avoids that.` : ''}

\`\`\`
${records}
\`\`\``,
    '',
  ];
  if (tls === 'files') {
    lines.push(`**Certificate.** Caddy serves the company\u2019s own certificate. Put it into
\`${CERT_DIR}/\` beside this file before the first start:

- \`${CERT_FILE}\` — the certificate for every name above (a wildcard
  \`*.${plan.domain}\` with \`${plan.domain}\` as a second name does it), followed by
  any intermediate certificates, PEM;
- \`${KEY_FILE}\` — its private key, PEM, unencrypted (Caddy starts unattended),
  readable by root only: \`chmod 600 ${KEY_FILE}\`;
- \`${COMPANY_CA_FILE}\` (optional) — the company\u2019s root, so the setup assistant
  can check the stack over HTTPS.

Re-running \`deploy/provision.mjs\` (or the assistant) checks them: every name
covered, valid for at least ${CERT_MIN_DAYS} more days, the key belongs to the certificate.
Renewing is the IT\u2019s: replace both files, run the check again, then
\`docker compose restart caddy\`. Every device must already trust the
authority that signed it — with a certificate of the company\u2019s own authority
that is normally the case on its Windows machines (Group Policy), but not on
private phones.`);
  } else {
    lines.push(`**Certificate.** Caddy is its own certificate authority here. On its first
start it creates \`${CADDY_ROOT_FILE}\` (valid ten years) and signs short-lived
certificates for every name above, renewing them itself. Browsers trust them
only once they trust that root, so hand it to every device **once**:

- **Windows** (the usual way): Group Policy → Computer Configuration →
  Windows Settings → Security Settings → Public Key Policies → *Trusted Root
  Certification Authorities* → Import \`root.crt\`. Single machine:
  \`certutil -addstore -f Root root.crt\` as administrator.
- **macOS:** open \`root.crt\` in Keychain Access, System keychain, set it to
  *Always Trust*.
- **iPhone / iPad:** install the profile, then Settings → General → About →
  Certificate Trust Settings → turn it on.
- **Android:** Settings → Security → Encryption & credentials → Install a
  certificate → CA certificate.
- **Firefox** keeps its own store unless \`security.enterprise_roots.enabled\`
  is on (Group Policy sets it).

The folder also holds the authority\u2019s **private key**. It is what lets
anyone sign a certificate every device of the company believes, so it stays
on this host, readable by root only, and goes into every backup (encrypted
with \`BACKUP_PASSPHRASE\`): after a restore the devices keep trusting the
stack without a new rollout. Run the backups as root — the key is not
readable by anyone else. Deleting \`${CADDY_CA_DIR}/\` makes Caddy start a new authority
that no device trusts.`);
  }
  lines.push(
    '',
    `**From outside.** Phones and laptops outside the office reach the stack
through the company\u2019s VPN, as any other internal system. Push notifications
to phones and anything else that leaves the network are listed in
\`docs/NETWORK.md\` in the repository.`,
  );
  return lines.join('\n');
}

/** The setup image as this stack names it: pinned where the release said how, by tag in a bundle. */
function setupImageOf(plan) {
  return plan.images.digests?.[SETUP_IMAGE] && !plan.offline
    ? imageRef(SETUP_IMAGE, plan.images)
    : imageRef(SETUP_IMAGE, { version: plan.images.version, registry: plan.images.registry });
}

export function renderReadme(plan) {
  const table = (rows) => rows.map((cells) => `| ${cells.join(' | ')} |`).join('\n');
  const credRows = plan.modules
    .filter(({ mod }) => mod.env.secrets.includes('ADMIN_PASSWORD'))
    .map(({ mod, url, prefix }) => [
      `${mod.n} ${mod.title}`,
      `<${url}>`,
      '`admin`',
      `\`${prefix}ADMIN_PASSWORD\` in \`.env\``,
    ]);
  const ssoModules = plan.modules.filter(({ mod }) => mod.constraints.supportsSso);
  const localModules = plan.modules.filter(({ mod }) => !mod.constraints.supportsSso);

  return `# ${plan.customer} — platform stack

GENERATED by \`deploy/provision.mjs\` on ${plan.generatedAt}. The selection lives
in [\`manifest.json\`](./manifest.json); re-run the generator to change it and
edit \`.env\` to change values. \`docker-compose.yml\` and \`Caddyfile\` are
generated artifacts — hand edits are lost on the next run.
\`VERFAHRENSDOKUMENTATION.md\` is the technical half of the procedure documentation
a tax audit asks for (GoBD): keep every dated version of it.

One stack for one customer — see
[\`docs/DEPLOYMENT-MODEL.md\`](../../docs/DEPLOYMENT-MODEL.md).

## What is in this stack

**Modules (${plan.modules.length})**

${table([
  ['Module', 'URL', 'Sign-in'],
  ['---', '---', '---'],
  ...plan.modules.map(({ mod, url }) => [
    `${mod.n} ${mod.title}`,
    `<${url}>`,
    mod.constraints.supportsSso ? 'PS-01 single sign-on' : 'own local login',
  ]),
])}

**Platform Services (${plan.services.length}${plan.allServices ? ', all of them by --all-services' : ' — only what the modules reference'})**

${table([
  ['Service', 'Route', 'Internal'],
  ['---', '---', '---'],
  ...plan.services.map(({ service, name }) => [
    `${service.n} ${service.label}`,
    `\`https://${plan.domain}${service.routePrefix}\``,
    `\`${name}:${service.defaultPort}\``,
  ]),
])}

${
  plan.needsTicker
    ? `A **ticker** sidecar POSTs \`/api/tick\` once a minute to ${plan.tickTargets
        .map((s) => s.n)
        .join(', ')} — the tick-driven services in this stack.`
    : 'No **ticker** sidecar: no service in this stack is tick-driven.'
}
${
  plan.localModel
    ? `
**AI on this server.** PS-14 runs \`${plan.localModel.id}\` in the \`ps14-engine\`
container (${plan.localModel.gpu ? 'on the NVIDIA GPU' : 'on the CPU'}, memory ceiling ${plan.localModel.memoryMb} MB). On its first
start PS-14 downloads the model — several gigabytes, minutes to an hour — and
checks its digest; until then PS-04 has no local model to offer. Watch it with
\`docker compose logs -f ps14\`. PS-04 approves the model by itself (price 0,
personal data allowed: nothing leaves the server). The weights live in the
\`ps14-engine-models\` volume and are not backed up: after a loss they are
downloaded again. See docs/LOCAL-AI.md.
`
    : ''
}
## Before you start

${
  plan.placeholders.length > 0
    ? `\`.env\` contains ${plan.placeholders.length} \`${PLACEHOLDER}\` value(s) that only you can supply:

${plan.placeholders
        .map((name) => `- \`${name}\`${PLACEHOLDER_HINTS[name] ? ` — ${PLACEHOLDER_HINTS[name]}` : ''}`)
        .join('\n')}

Every container runs \`NODE_ENV=production\`, so a service whose secret is still
a default refuses to boot — but a \`${PLACEHOLDER}\` seller VAT id will happily
print itself onto an invoice. Fill them in first.`
    : 'Nothing is left blank — every value in `.env` is set.'
}

${renderReach(plan)}

## Verify before going live

\`\`\`sh
cd <repo>/deploy && npm run predeploy -- --manifest <path to this directory>/manifest.json
\`\`\`

(or directly: \`node <repo>/deploy/smoke-stack.mjs --manifest ./manifest.json\`)

Boots exactly this stack as local processes in production mode with generated
secrets — no Docker — and asserts every service and module answers
\`/api/health\` and \`/api/ready\`, every platform URL a module is wired to is
reachable, each module still boots standalone with no service URLs at all,
single sign-on works where the registry says it should and is absent where it
should not, security headers are present on module responses, the boot guard
really does refuse a default secret, and this directory's \`.env\` has no
\`${PLACEHOLDER}\` left in it. Run it before the first \`docker compose up\` and
after every upgrade.

## Bring-up

${
  plan.offline
    ? renderOfflineBringUp(plan)
    : plan.images
    ? `The images are the ${plan.images.version} release from \`${plan.images.registry}\`${plan.images.digests ? ', each pinned to its digest (the tag alone could be pushed again)' : ''}; this
host needs Docker and nothing else. While the images are private, sign in once
with a GitHub token that has \`read:packages\`:

\`\`\`sh
docker login ${plan.images.registry.split('/')[0]}
docker compose pull
docker compose up -d
docker compose ps            # every container should become healthy
\`\`\``
    : `\`\`\`sh
docker compose up -d --build
docker compose ps            # every container should become healthy
\`\`\``
}

## Credentials

${
  credRows.length > 0
    ? table([['Module', 'URL', 'User', 'Password'], ['---', '---', '---', '---'], ...credRows])
    : 'No module in this stack has its own admin login.'
}

${
  ssoModules.length > 0
    ? `${ssoModules
        .map(({ mod }) => mod.n)
        .join(
          ', ',
        )} delegate login to PS-01 when it is reachable. On its first start PS-01 creates the \`${plan.org}\` organization with one owner — sign in as \`${plan.settings.OWNER_EMAIL}\` with \`PS01_OWNER_PASSWORD\` from \`.env\`, change that password, and add everyone else from there. PS-01 reads both only once: editing them later changes nothing. It loads no demo accounts in production. The local passwords above stay valid as the break-glass path when PS-01 is down.`
    : ''
}${
    localModules.length > 0
      ? `\n\n${localModules.map(({ mod }) => mod.n).join(', ')} keep their own identity model and do not use PS-01 (docs/PLATFORM-READINESS.md, item C1). Where one of them keeps accounts of its own, its password above creates the first administrator on the first start and is read only then: change it after signing in, and add everyone else in the module.`
      : ''
  }

Every module starts empty: a production stack loads no example data and no demo
accounts.

Platform Service operator consoles use \`admin\` with the per-service
\`PS**_ADMIN_PASSWORD\` from \`.env\`.

## Hardening knobs

Every service and module ships security headers, a default-deny CORS policy and
per-IP rate limits (\`server/hardening.ts\`). HSTS is on automatically because
these containers run \`NODE_ENV=production\`. To tune them, set them in a
\`docker-compose.override.yml\` beside this file, which Compose reads by itself
and the generator never writes (\`docker-compose.yml\` it does):
\`RATE_LIMIT_RPM\` (default 600), \`LOGIN_RATE_LIMIT_RPM\` (20),
\`CORS_ORIGINS\` (empty = same-origin only), \`REQUEST_TIMEOUT_MS\` (30000).
A value you do not want in that file goes into \`.env\` and is named there as
\`\${NAME}\`: lines you add to \`.env\` are kept by \`--keep-secrets\`.

Optional per-module settings with working defaults are listed in each module's
\`.env.example\`; a value absent from this stack's \`.env\` simply keeps its
default.

${renderLanguage(plan)}${renderMail(plan)}${renderPayments(plan)}${renderEgress(plan)}## Monitoring

\`\`\`sh
$EDITOR monitoring/alertmanager.yml     # put a real receiver in first
docker compose --profile monitoring up -d
\`\`\`

Prometheus, Alertmanager, blackbox-exporter and node-exporter are generated into
\`monitoring/\` and start only with that profile, so they cost nothing until you
want them. What they watch:

- **every service's own metrics** (\`/api/metrics\`): request counters plus the
  domain gauges — queue depths, dead letters, and PS-07's chain verdict;
- **every service AND module's readiness** (\`/api/ready\`, probed through
  blackbox-exporter, since the modules publish no Prometheus metrics);
- **every public name through Caddy**: is it served, and when does its
  certificate end;
- **the host's disks**, read-only and without privileges, and the **age of the
  last successful backup**.

The rules in \`monitoring/alerts.yml\` are generated for THIS selection — a rule
watching a metric no service here publishes would never fire, and silence that
looks like health is worse than no rule. They cover a container being down or
unready, sustained 5xx, and the failures that are otherwise invisible: a disk
filling up, a certificate nobody renewed, a backup that has not run, a queue
that stops draining (the ticker died and mail is quietly not going out), dead
letters, payments stuck in processing, and an audit chain that no longer
verifies.

\`monitoring/alertmanager.yml\` is the one file here you are meant to edit: it
ships with a placeholder receiver, and once that is replaced a re-provision
leaves the file alone. Point it at your mail provider or a webhook
you actually carry a pager on — deliberately **not** at PS-03 in this stack,
because an alerting path that runs through the system it watches goes quiet
exactly when you need it.

Neither Prometheus nor Alertmanager is exposed through Caddy: they have no
authentication of their own, and listen on this host alone. Reach them through
an SSH tunnel — \`ssh -L 19090:localhost:19090 -L 19093:localhost:19093 <host>\`,
then http://localhost:19090 (Prometheus) and http://localhost:19093 (Alertmanager).

## Backups

Where backups go is set in \`backup.env\` beside this file. It came with a
generated passphrase and **no target**, so set one before the first night:

${
  plan.images
    ? `\`\`\`sh
./backup.sh setup     # asks: NAS folder, SFTP or S3? writes backup.env
./backup.sh check     # every target writable? add --test-alert to send a test alert
\`\`\`

Then schedule the nightly run and a weekly restore drill in root's crontab
(\`sudo crontab -e\`), with this folder's path on the host:

\`\`\`
0 2 * * *  <this directory>/backup.sh run    >> <this directory>/backup.log 2>&1
0 5 * * 0  <this directory>/backup.sh verify >> <this directory>/backup.log 2>&1
\`\`\`

\`backup.sh\` needs nothing but Docker: it runs the backup tool from the
\`setup\` image of this release, with the Docker socket (to snapshot each
container through \`docker compose exec\`) and this folder mounted at the same
path. A NAS folder target must be mounted on the host before the run — the
job refuses a folder that is not there rather than writing to the system disk.`
    : `\`\`\`sh
node <repo>/deploy/backup.mjs setup "$(pwd)"    # asks: NAS folder, SFTP or S3? writes backup.env
node <repo>/deploy/backup.mjs check "$(pwd)"    # every target writable? --test-alert sends a test alert
\`\`\`

Then schedule the nightly run and a weekly restore drill from the host's cron:

\`\`\`
0 2 * * *  <repo>/deploy/backup.sh <this directory> >> <this directory>/backup.log 2>&1
0 5 * * 0  node <repo>/deploy/backup.mjs verify <this directory> >> <this directory>/backup.log 2>&1
\`\`\``
}

Each run snapshots every container that can back itself up (online-consistent,
never a file copy of a live database), packs the snapshots together with this
directory's \`.env\`, compose file and manifest into ONE archive, encrypts it
with \`BACKUP_PASSPHRASE\` and copies it to every target in \`BACKUP_TARGETS\`
— a mounted NAS folder, \`sftp://user@nas/path\` or \`s3://bucket/prefix\`.
Retention (7 daily, 4 weekly, 12 monthly by default) runs on each target; the
last few snapshots also stay on each volume for a quick rollback. A failure
POSTs to \`BACKUP_ALERT_URL\`; \`BACKUP_HEARTBEAT_URL\` is pinged on success, so
a monitor notices when backups stop altogether. The outcome of the last run is
in \`backup-status.json\`.

**Keep \`BACKUP_PASSPHRASE\` somewhere other than this host** — a password
manager, a sealed envelope. It is the one thing a restore cannot do without.
\`backup.env\` itself is never put into an archive, and a re-provision never
overwrites it.

**Restore** (same host after a bad update, or a new host after losing this
one — put \`backup.env\` back first${plan.images ? ', and `backup.sh`: every archive holds a copy, and any stack of this release generates the same one' : ''}):

${
  plan.images
    ? `\`\`\`sh
./backup.sh list
./backup.sh restore                  # unpack the newest beside the stack
./backup.sh restore --apply --yes    # …and write it into the volumes
\`\`\``
    : `\`\`\`sh
node <repo>/deploy/backup.mjs list    "$(pwd)"
node <repo>/deploy/backup.mjs restore "$(pwd)"                  # unpack the newest beside the stack
node <repo>/deploy/backup.mjs restore "$(pwd)" --apply --yes    # …and write it into the volumes
\`\`\``
}

It is all or nothing: if one service cannot be written, every one goes back to
the data it had. **Before anybody works in a restored stack**, do what the
archive cannot know: move the number ranges past the last invoice, credit note,
offer and order sent since, and compare open payment runs with the bank
statement — otherwise numbers go out twice and suppliers are paid twice.

Full runbook, with the commands: \`docs/BACKUP-RESTORE.md\` in the repository.
${
  plan.services.some(({ service }) => service.secrets.includes('EBICS_KEY_SECRET'))
    ? `
### ⚠️ \`PS12_EBICS_KEY_SECRET\` is unrecoverable

Of every secret in \`.env\`, this one is different in kind. It encrypts the RSA
private keys PS-12 uses to sign payments. Losing it does not log anyone out —
it makes every stored bank key undecryptable, and the only recovery is a fresh
key exchange with the bank: new keys, a new INI letter signed by hand and
posted, and days with no outgoing payments while it is processed.

Keep a copy wherever this customer's other unrecoverable material lives, and
**never let a re-provision overwrite it** — see Upgrades below. PS-12 refuses to
boot when the configured secret cannot open the key store, which turns silent
data loss into a startup failure; the backup is what actually saves you.
`
    : ''
}
## Upgrades

${
  plan.offline
    ? `Back up first: migrations apply on boot and only go forward. An update comes
the way the installation did — a bundle of the new release, made on a machine
with internet from this stack re-provisioned with the new \`--image-version\`
(and \`--offline --force --keep-secrets\`):

\`\`\`sh
./bundle/load.sh .           # the new bundle, checked and loaded
docker compose up -d
\`\`\`

Images of the previous release stay loaded until \`docker image prune -a\`:
keep them until the new one has run for a while.`
    : plan.images
    ? `Back up first: migrations apply on boot and only go forward, so going back
to the previous images means restoring the backup taken before the upgrade
(\`deploy/backup.mjs restore\`), not just the older tag — an older build
refuses to start on a database a newer one has upgraded. Then re-provision
with the new \`--image-version\` (and \`--force --keep-secrets\`${plan.images.digests ? ', and \`--image-digests images-<new version>.json\` from that release — the pins of this one do not carry over to another version' : ''}), and:

\`\`\`sh
docker compose pull && docker compose up -d
\`\`\``
    : `Back up first (\`node <repo>/deploy/backup.mjs run\`): migrations apply on boot and
only go forward. Going back to the older checkout means restoring that backup —
an older build refuses to start on a database a newer one has upgraded.

\`\`\`sh
cd <repo> && git pull
cd ${'`'}dirname this file${'`'} && docker compose up -d --build
\`\`\`

Migrations are append-only and idempotent and apply on boot, so rolling this
customer forward is pull + rebuild + restart.`
} If the module selection changed,
re-run \`deploy/provision.mjs\` with \`--force --keep-secrets\` — it regenerates
\`docker-compose.yml\` and \`Caddyfile\` and keeps every secret of the
existing \`.env\`, also of a service you leave out. Options you do not repeat
(\`--mail\`, \`--tls\`, \`--org\` …) stay as they are, and the \`.env\` it replaces
remains as \`.env.<time>\`.${
  plan.services.some(({ service }) => service.secrets.includes('EBICS_KEY_SECRET'))
    ? ` **\`--force\` without \`--keep-secrets\` generates a fresh
value for every secret, \`PS12_EBICS_KEY_SECRET\` included — copy the running
one back in before bringing the stack up, or this customer's bank connections
are gone.**`
    : ''
}

## When somebody asks for their data

"Send me everything you hold about me" (Art. 15 GDPR) has to be answered within a
month. One command asks every service and every module of this stack:

\`\`\`sh
${
  plan.images
    ? `docker run --rm${plan.offline ? ' --pull never' : ''} --user "$(id -u):$(id -g)" -v "$PWD:/stack"${plan.tls === 'internal' ? ` -e NODE_EXTRA_CA_CERTS=/stack/${CADDY_ROOT_FILE}` : ''} \\
  ${setupImageOf(plan)} export-subject \\
  --manifest /stack/manifest.json --subject ada@example.com \\
  --also DE89370400440532013000 --also "Ada Example" --out /stack/subject-ada`
    : `${plan.tls === 'internal' ? `NODE_EXTRA_CA_CERTS=${CADDY_ROOT_FILE} ` : ''}node <repo>/deploy/export-subject.mjs --manifest manifest.json --subject ada@example.com \\
  --also DE89370400440532013000 --also "Ada Example" --out subject-ada`
}
\`\`\`

The folder then holds \`report.json\` and the files, readable by you alone. Before
it goes out:

1. **Nothing missing.** The command fails while a source could not be asked, and
   names it (\`gaps\` in the report). Run it again into a new folder.
2. **Read \`check_by_hand\`** in each module's answer: records that carry only the
   same name, internal notes, free text that may name somebody else. Whether they
   belong into the answer is for a person to decide.
3. **Make sure who is asking**, send it safely, and delete the folder.

The modules' change logs and PS-07 say that somebody was asked about, never who.${plan.tls === 'files' ? `

If this machine does not know the company's certificate authority, name its file:
\`NODE_EXTRA_CA_CERTS\`${plan.images ? ' (with `-e` and a path under `/stack`)' : ''}.` : ''}

## Decommissioning

\`docker compose down -v\` alone is not the erasure of this customer: the backups
are still there. In this order:

1. **Hand over or keep what the law keeps.** Invoices, bank statements and
   payroll records have to be kept for years (§ 147 AO, § 132 BAO) — by the
   customer, whoever ran the server. Agree in writing who holds them, and give
   the customer a last archive with its passphrase before anything is deleted.
2. **The running data:** \`docker compose down -v\` deletes every volume of this
   stack.
3. **The backups:** every target in \`backup.env\` holds up to twelve monthly
   archives. Delete this stack's archives there (\`backup.mjs list\` names them),
   and look for versions or snapshots the storage keeps on its own.
4. **The stack folder:** \`.env\` with its secrets, \`backup.env\`, \`certs/\`,
   \`restore-*/\`, \`.backup-work/\` — and the passphrase in the password manager.
5. **Outside this server:** what was sent to others stays with them — the AI
   vendor, Stripe, the mail provider, the bank.

Only then can the erasure be confirmed (Art. 28(3)(g) GDPR).
`;
}

// ── Certificates ─────────────────────────────────────────────────────────────

/** Every name a browser opens in this stack: the platform domain and each module's. */
export function hostNamesOf(plan) {
  return [plan.domain, ...plan.modules.map(({ subdomain }) => `${subdomain}.${plan.domain}`)];
}

/** Below this, a certificate is refused: someone is about to be woken by every browser of the company. */
export const CERT_MIN_DAYS = 30;

/**
 * What is wrong with the company's certificate for these names, or [] when
 * nothing is. Checked when the stack is written and again by the assistant,
 * because Caddy itself only finds out on start — and a certificate that
 * misses one module's name lets every other module work, which is exactly
 * how nobody notices until that module's first user.
 */
export function certificateProblems({ certPem, keyPem, names, now = Date.now() }) {
  let cert;
  try {
    cert = new X509Certificate(certPem);
  } catch {
    return [`${CERT_FILE} is not a PEM certificate`];
  }
  const problems = [];
  const missing = names.filter((name) => cert.checkHost(name) === undefined);
  if (missing.length > 0) problems.push(`${CERT_FILE} does not cover ${missing.join(', ')} — a wildcard *.<domain> plus the domain itself covers every module`);
  const notAfter = Date.parse(cert.validTo);
  if (Date.parse(cert.validFrom) > now) problems.push(`${CERT_FILE} is not valid before ${cert.validFrom}`);
  if (notAfter <= now) problems.push(`${CERT_FILE} expired on ${cert.validTo}`);
  else if (notAfter - now < CERT_MIN_DAYS * 86_400_000) problems.push(`${CERT_FILE} expires on ${cert.validTo}, in less than ${CERT_MIN_DAYS} days`);
  if (keyPem === undefined) {
    problems.push(`${KEY_FILE} is missing`);
  } else {
    try {
      if (!cert.checkPrivateKey(createPrivateKey(keyPem))) problems.push(`${KEY_FILE} is not the key of ${CERT_FILE}`);
    } catch {
      problems.push(`${KEY_FILE} is not a PEM private key (an encrypted key cannot be used: Caddy starts unattended)`);
    }
  }
  return problems;
}

/**
 * The company certificate in a stack folder: absent (to be put there before
 * the first start), or present and checked. Present and wrong is a failure,
 * not a warning — fail closed.
 */
export function checkStackCertificate(plan, dir, now = Date.now()) {
  if ((plan.tls ?? 'acme') !== 'files') return { state: 'not-needed', problems: [] };
  const cert = join(dir, CERT_FILE);
  if (!existsSync(cert)) return { state: 'missing', problems: [] };
  const key = join(dir, KEY_FILE);
  const problems = certificateProblems({
    certPem: readFileSync(cert, 'utf8'),
    keyPem: existsSync(key) ? readFileSync(key, 'utf8') : undefined,
    names: hostNamesOf(plan),
    now,
  });
  return { state: problems.length === 0 ? 'ok' : 'invalid', problems };
}

// ── Writing ──────────────────────────────────────────────────────────────────

/**
 * The backup job of a stack on release images: backup.mjs from the setup
 * image of the same release, so the host needs Docker and nothing else. The
 * container gets the socket (it must `docker compose exec` into every
 * service, as the host script did) and the stack folder at the SAME path —
 * compose resolves ./Caddyfile and the restore's bind mounts on the host,
 * where the daemon runs. Folder targets, the SFTP key and host keys, a passphrase
 * file and the scratch folder from backup.env are mounted the same way, with --mount, which refuses a
 * missing source: `-v` would create an empty /mnt/nas on the system disk and
 * hide an unmounted NAS behind a backup that "worked".
 */
export function renderBackupScript(plan) {
  const ref = setupImageOf(plan);
  return `#!/bin/sh
# GENERATED by deploy/provision.mjs on ${plan.generatedAt} — backups of this stack.
#
#   ./backup.sh setup      where backups go (NAS folder, SFTP, S3) → backup.env
#   ./backup.sh check      every target writable?
#   ./backup.sh run        the nightly job          (cron: see README.md)
#   ./backup.sh verify     fetch + decrypt the newest — the restore drill
#   ./backup.sh list | restore [--apply --yes]
#
# Runs backup.mjs in ${ref.split('@')[0]}
# with the Docker socket, as root: what reaching every container takes.
set -eu
IMAGE='${ref}'
STACK="$(cd "$(dirname "$0")" && pwd)"
COMMAND="\${1:-run}"
[ $# -gt 0 ] && shift

MOUNTS="--mount type=bind,src=$STACK,dst=$STACK"
if [ -f "$STACK/backup.env" ]; then
  for value in $(grep -E '^BACKUP_(TARGETS|SFTP_IDENTITY|SFTP_KNOWN_HOSTS|PASSPHRASE_FILE|WORK_DIR)=' "$STACK/backup.env" | cut -d= -f2- | tr -d "'\\\""); do
    case "$value" in
      file://*) value="\${value#file://}" ;;
      /*) ;;
      *) continue ;;
    esac
    case "$value" in "$STACK"|"$STACK"/*) continue ;; esac
    MOUNTS="$MOUNTS --mount type=bind,src=$value,dst=$value"
  done
fi
# The registry login of this host, for a restore that has to pull images.
if [ -f "\${HOME:-/root}/.docker/config.json" ]; then
  MOUNTS="$MOUNTS --mount type=bind,src=\${HOME:-/root}/.docker/config.json,dst=/root/.docker/config.json,readonly"
fi
# The host keys this host already trusts: sftp asks nobody at 2 a.m., so an
# unknown server is refused, and the job container would know none.
if [ -f "\${HOME:-/root}/.ssh/known_hosts" ]; then
  MOUNTS="$MOUNTS --mount type=bind,src=\${HOME:-/root}/.ssh/known_hosts,dst=/root/.ssh/known_hosts,readonly"
fi
# setup only learns now which folders and keys the job needs, and this
# container was started without them: write backup.env here, test it in another.
if [ "$COMMAND" = setup ]; then set -- --no-check "$@"; fi
TTY=-i
[ -t 0 ] && [ -t 1 ] && TTY=-it

# shellcheck disable=SC2086 # MOUNTS is a list of options
docker run --rm $TTY${plan.offline ? ' --pull never' : ''} --user root --hostname "$(hostname)" \
  -v /var/run/docker.sock:/var/run/docker.sock $MOUNTS \
  "$IMAGE" backup "$COMMAND" "$STACK" "$@"
if [ "$COMMAND" = setup ]; then exec sh "$0" check; fi
`;
}

const ALERTMANAGER_FILE = 'monitoring/alertmanager.yml';

export function renderAll(plan, buildContext) {
  return {
    ...(plan.images ? { 'backup.sh': renderBackupScript(plan) } : {}),
    'docker-compose.yml': renderCompose(plan, buildContext),
    '.env': renderEnv(plan),
    Caddyfile: renderCaddyfile(plan),
    'README.md': renderReadme(plan),
    [PROCEDURE_DOC]: renderProcedureDoc(plan, RETENTION_SETTINGS),
    'manifest.json': renderManifest(plan),
    'monitoring/prometheus.yml': renderPrometheus(plan),
    'monitoring/alerts.yml': renderAlerts(plan),
    [ALERTMANAGER_FILE]: renderAlertmanager(plan),
    'monitoring/blackbox.yml': renderBlackbox(plan),
  };
}

/** Write a planned stack into `outDir`. Refuses a non-empty directory. */
export function writeStack(plan, outDir, { force = false } = {}) {
  const abs = isAbsolute(outDir) ? outDir : resolve(process.cwd(), outDir);
  // A folder holding only certs/ counts as empty: the IT puts the company's
  // certificate there first, and the stack is written around it.
  if (existsSync(abs) && readdirSync(abs).some((name) => name !== CERT_DIR) && !force) {
    fail(`${abs} is not empty — pass --force to overwrite it`);
  }
  // The directory holds every secret of the customer: private from the start,
  // so no other account on the host can list or open it, not even in the
  // moment between a file being written and its mode being narrowed.
  // A certificate already there that cannot serve the stack stops the run
  // before anything is written, so the folder is left as it was.
  const cert = checkStackCertificate(plan, abs);
  if (cert.state === 'invalid') fail(`the certificate in ${join(abs, CERT_DIR)} cannot serve this stack:\n  - ${cert.problems.join('\n  - ')}`);
  mkdirSync(abs, { recursive: true, mode: 0o700 });
  const files = renderAll(plan, buildContextFor(abs));
  const envFile = join(abs, '.env');
  // Whatever happens to the new one: the keys the stack runs with now stay
  // beside it until the operator removes them. Not `cp` afterwards — a write
  // that breaks off must find the old file still there.
  let previousEnv = null;
  if (existsSync(envFile)) {
    const old = readFileSync(envFile);
    const withoutDate = (text) => text.replace(/^# GENERATED .*$/m, '');
    if (withoutDate(old.toString('utf8')) !== withoutDate(files['.env'])) {
      previousEnv = `.env.${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}`;
      for (let n = 2; existsSync(join(abs, previousEnv)); n += 1) previousEnv = previousEnv.replace(/(-\d+)?$/, `-${n}`);
      writeFileSync(join(abs, previousEnv), old, { mode: 0o600, flag: 'wx' });
    }
  }
  // Before Docker does: a mount whose folder is missing is created as root's.
  mkdirSync(join(abs, TEXTFILE_DIR), { recursive: true });
  const alertmanager = join(abs, ALERTMANAGER_FILE);
  // The one generated file the operator is asked to edit: once a receiver is
  // in it, it is theirs, and overwriting it would silence every alert.
  const keptAlertmanager = existsSync(alertmanager) && !readFileSync(alertmanager, 'utf8').includes(`http://${PLACEHOLDER}`);
  if (keptAlertmanager) delete files[ALERTMANAGER_FILE];
  for (const [name, contents] of Object.entries(files)) {
    const target = join(abs, name);
    if (name.includes('/')) mkdirSync(dirname(target), { recursive: true });
    if (name !== '.env') {
      writeFileSync(target, contents);
      continue;
    }
    // .env is created 0600 rather than narrowed after the fact: a umask-022
    // write leaves it world-readable until the chmod below runs. Written
    // aside and renamed, so there is no moment with half a file of keys.
    rmSync(`${target}.new`, { force: true });
    writeFileSync(`${target}.new`, contents, { mode: 0o600, flag: 'wx' });
    renameSync(`${target}.new`, target);
  }
  // The certificate folder: the company's key goes in here (`files`), or
  // Caddy's authority with its root key (`internal`). Private like .env, and
  // never emptied by a re-provision — it is not a generated file.
  const tls = plan.tls ?? 'acme';
  if (tls !== 'acme' || plan.mail === 'smtp') mkdirSync(join(abs, CERT_DIR), { recursive: true, mode: 0o700 });
  if (plan.mail === 'smtp') {
    // PS-03 is not root and mounts this folder: certs/ around it stays private.
    mkdirSync(join(abs, MAIL_CA_DIR), { recursive: true });
    chmodSync(join(abs, MAIL_CA_DIR), 0o755);
    // A stack from before this folder had the root in certs/ itself. Left there
    // alone, PS-03 would refuse to start: SMTP_CA_FILE names a file it cannot see.
    if (existsSync(join(abs, COMPANY_CA_FILE)) && !existsSync(join(abs, MAIL_CA_FILE))) {
      copyFileSync(join(abs, COMPANY_CA_FILE), join(abs, MAIL_CA_FILE));
      chmodSync(join(abs, MAIL_CA_FILE), 0o644);
    }
  }
  if (tls !== 'acme') {
    if (tls === 'internal') mkdirSync(join(abs, CADDY_CA_DIR), { recursive: true, mode: 0o700 });
  }
  // Secrets: readable by the operator only — also when --force rewrote a
  // .env that already existed, whose mode writeFileSync leaves as it was.
  chmodSync(join(abs, '.env'), 0o600);
  if (files['backup.sh']) chmodSync(join(abs, 'backup.sh'), 0o700);
  const written = Object.keys(files);

  // backup.env is written once and never again. Its passphrase encrypts every
  // archive already on the NAS; a re-provision (--force) that replaced it
  // would make all of them unopenable, and it holds the target the operator
  // configured by hand. Targets start empty: until one is set, the nightly
  // run snapshots locally and fails loudly, which is the honest state.
  const backupConfig = join(abs, BACKUP_CONFIG);
  if (!existsSync(backupConfig)) {
    writeFileSync(backupConfig, renderBackupConfig({ BACKUP_PASSPHRASE: newSecret(24) }), { mode: 0o600 });
    chmodSync(backupConfig, 0o600);
    written.push(BACKUP_CONFIG);
  }
  return { dir: abs, files: written, previousEnv, keptAlertmanager };
}

// ── CLI entry point ──────────────────────────────────────────────────────────

/** Whichever of the relative and absolute path reads better in a shell hint. */
function shorterPath(target) {
  const rel = relative(process.cwd(), target) || '.';
  return rel.startsWith('..') ? target : rel;
}

function summarize(plan, written) {
  const out = [];
  out.push('');
  out.push(`  Provisioned "${plan.customer}" into ${written.dir}`);
  out.push('');
  out.push(`  Modules   ${plan.modules.length}`);
  for (const { mod, url, sourceOf, sourceViewsOnly } of plan.modules) {
    const source = sourceOf
      ? sourceViewsOnly
        ? `reports on ${sourceOf} (report_* views only)`
        : `reports on ${sourceOf} (full schema — it publishes no report_* views)`
      : mod.constraints.acceptsSourceDb
        ? 'reports on its own source db (no --source-db given)'
        : '';
    out.push(`    ${mod.n}  ${url.padEnd(44)} ${source}`.trimEnd());
  }
  out.push(`  Services  ${plan.services.length}${plan.allServices ? ' (--all-services)' : ' (minimal set)'}`);
  out.push(`    ${plan.services.map(({ service }) => service.n).join(', ')}`);
  if (plan.localModel) out.push(`  Local AI  ${plan.localModel.id} — engine ${plan.localModel.memoryMb} MB, ${plan.localModel.gpu ? 'GPU' : 'CPU'}`);
  out.push(`  Ticker    ${plan.needsTicker ? `yes — ${plan.tickTargets.map((s) => s.n).join(', ')}` : 'not needed'}`);
  const tlsLabel = { acme: 'Let\u2019s Encrypt', files: `the company\u2019s own (${CERT_DIR}/)`, internal: `Caddy\u2019s own authority (${CADDY_ROOT_FILE})` }[plan.tls ?? 'acme'];
  out.push(`  Network   ${plan.network ?? 'public'}${plan.bind ? ` on ${plan.bind}` : ''} — certificate from ${tlsLabel}`);
  out.push(`  Language  ${languages.find((l) => l.code === plan.language).name} (--language ${plan.language}) — for notifications, mails and documents`);
  const wired = plan.modules.flatMap(({ mod, peers }) =>
    peers.map((peer) => `${mod.n} → ${peer.id} (${peer.urlEnv})`),
  );
  if (wired.length > 0) out.push(`  Bridges   ${wired.join(', ')}`);
  out.push(`  Files     ${written.files.join(', ')}`);
  if (written.previousEnv) out.push(`  Before    ${written.previousEnv} — the .env this one replaces; delete it once the stack runs`);
  if (written.keptAlertmanager) {
    out.push(`  Kept      ${ALERTMANAGER_FILE} — it has your receiver in it`);
    const phones = plan.services.some(({ service }) => service.id === 'ps-03-notification-hub');
    if (phones && !/api\/alerts\/alertmanager/.test(readFileSync(join(written.dir, ALERTMANAGER_FILE), 'utf8'))) {
      out.push('            It sends nothing to the administrators\u2019 phones; the receiver "phones" of a fresh stack does.');
    }
  }
  out.push('');
  if (plan.placeholders.length > 0) {
    out.push(`  ${plan.placeholders.length} value(s) still need filling in .env:`);
    for (const name of plan.placeholders) out.push(`    ${name}=${PLACEHOLDER}`);
    out.push('');
  }
  const rel = shorterPath(written.dir);
  out.push('  Next:');
  if (plan.placeholders.length > 0) out.push(`    $EDITOR ${join(rel, '.env')}`);
  if (plan.tls === 'files' && checkStackCertificate(plan, written.dir).state === 'missing') {
    out.push(`    cp <certificate> ${join(rel, CERT_FILE)} && cp <key> ${join(rel, KEY_FILE)}    # covering ${hostNamesOf(plan).length} names, see README.md`);
  }
  out.push(`    node ${relative(process.cwd(), join(REPO_ROOT, 'deploy/smoke-stack.mjs'))} --manifest ${join(rel, 'manifest.json')}`);
  if (plan.offline) {
    out.push(`    node ${relative(process.cwd(), join(REPO_ROOT, 'deploy/bundle.mjs'))} create --stack ${rel} --out ${join(rel, 'bundle')}    # here, with internet`);
    out.push(`    ${join(rel, 'bundle', 'load.sh')} ${rel} && cd ${rel} && docker compose up -d    # on the offline host`);
  } else out.push(
    plan.images
      ? `    (cd ${rel} && docker compose pull && docker compose up -d)    # images ${plan.images.version}`
      : `    (cd ${rel} && docker compose up -d --build)`,
  );
  out.push(
    plan.images
      ? `    ${join(rel, 'backup.sh')} setup    # where backups go (NAS, SFTP, S3)`
      : `    node ${relative(process.cwd(), join(REPO_ROOT, 'deploy/backup.mjs'))} setup ${rel}    # where backups go (NAS, SFTP, S3)`,
  );
  if (plan.tls === 'internal') out.push(`    # after the first start: hand ${join(rel, CADDY_ROOT_FILE)} to every device (README.md)`);
  out.push('');
  return out.join('\n');
}

/** The manifest.json of the stack `--force` is about to write over, or null. */
function knownManifest(argv) {
  const out = argv[argv.indexOf('--out') + 1];
  if (!argv.includes('--force') || !argv.includes('--out') || !out) return null;
  const file = join(resolve(out), 'manifest.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    if (argv.includes('--reset-options')) return null;
    return fail(`${file} is not readable JSON — what this stack was provisioned with is unknown. Repair it, or pass every option and --reset-options`);
  }
}

function main(argv) {
  const manifest = knownManifest(argv);
  const known = manifest && !argv.includes('--reset-options') ? withKnownOptions(argv, manifest) : { argv, taken: [] };
  const options = parseArgs(known.argv);
  if (options.help) {
    console.log(USAGE);
    return;
  }
  if (manifest && manifest.customer !== options.customer) fail(`${options.out} is the stack of "${manifest.customer}", not of "${options.customer}"`);
  if (known.taken.length > 0) console.log(`  As before (manifest.json): ${known.taken.join(', ')}`);
  let plan = planStack(options);
  if (manifest) {
    const change = selectionChange(plan, manifest);
    if (change.added.length > 0) console.log(`  New in the stack: ${change.added.join(', ')}`);
    if (change.removed.length > 0) console.log(`  No longer in the stack: ${change.removed.join(', ')} — volumes${options.keepSecrets ? ' and keys' : ''} stay`);
  }
  const existingEnv = join(resolve(options.out), '.env');
  if (options.keepSecrets) {
    if (!options.force) fail('--keep-secrets only makes sense with --force (re-provisioning an existing stack)');
    if (!existsSync(existingEnv)) fail(`--keep-secrets: there is no ${existingEnv} to keep secrets from`);
    const carried = carryOver(plan, readFileSync(existingEnv, 'utf8'));
    plan = carried.plan;
    console.log(`  Kept ${carried.kept.length} secret(s) from the existing .env; ${Object.keys(plan.secrets).length - carried.kept.length} new.`);
    if (carried.leftOver.length > 0) console.log(`  Kept, though nothing in this selection uses them: ${carried.leftOver.join(', ')}`);
  }
  const existingManifest = join(resolve(options.out), 'manifest.json');
  if (options.force && existsSync(existingManifest)) {
    const pinned = carryDigests(plan, readFileSync(existingManifest, 'utf8'));
    plan = pinned.plan;
    if (pinned.carried) console.log(`  Kept the ${plan.images.version} digests from the existing manifest.json.`);
  }
  const written = writeStack(plan, options.out, { force: options.force });
  console.log(summarize(plan, written));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    if (err instanceof ProvisionError) {
      console.error(`provision: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}
