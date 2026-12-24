#!/usr/bin/env node
/**
 * The setup assistant: a customer stack configured by clicking, not by flags.
 *
 *   node deploy/setup.mjs              # opens http://127.0.0.1:8815 in the browser
 *   node deploy/setup.mjs --port 9000 --no-open
 *
 * A small local web server with a wizard in front of the same functions the
 * command line uses — parseArgs, planStack and writeStack from provision.mjs,
 * backup.env from lib/backup-config.mjs, and smoke-stack.mjs / backup.mjs /
 * docker compose run as child processes whose output streams into the page.
 * Nothing here decides anything provision.mjs does not decide: the assistant
 * is a way to fill in its options, not a second generator that could drift.
 *
 * Node and a browser are all it needs, so it runs the same on Windows, macOS
 * and Linux; no dependency beyond Node's built-ins (CLAUDE.md, rule 6). On a
 * server without a desktop, forward the port: `ssh -L 8815:127.0.0.1:8815 host`.
 *
 * It writes secrets to disk and starts processes, so it is locked down like
 * one: it listens on the loopback interface only, refuses a Host header that
 * is not its own (DNS rebinding), and every /api call must carry the random
 * token printed at start-up (another site in the same browser cannot read it,
 * and a JSON content type keeps a cross-site form from posting at all).
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { get as httpsGet } from 'node:https';
import { rootCertificates } from 'node:tls';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { languages, modules as allModules, services as allServices, stackServicesOf } from '../modules/registry.mjs';
import {
  browserMemoryMb,
  CADDY_ROOT_FILE,
  carryDigests,
  carryOver,
  CERT_DIR,
  CERT_FILE,
  checkStackCertificate,
  COMPANY_CA_FILE,
  fillSettings,
  hostNamesOf,
  KEY_FILE,
  parseArgs,
  parseDotEnv,
  PLACEHOLDER,
  PLACEHOLDER_HINTS,
  planStack,
  ProvisionError,
  REPO_ROOT,
  writeStack,
} from './provision.mjs';
import { DEFAULT_IMAGE_REGISTRY } from './images.mjs';
import { LOCAL_MODELS } from './local-models.mjs';
import { CONFIG_FILE as BACKUP_CONFIG, ConfigError, KEYS as BACKUP_KEYS, loadConfig, MIN_PASSPHRASE, parseEnvFile, renderConfig } from './lib/backup-config.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const UI_DIR = join(HERE, 'setup');
const DEFAULT_PORT = 8815;
const MAX_BODY = 1024 * 1024;

/** Settings the generator always sets itself — never asked for in the form. */
const DERIVED_SETTINGS = new Set(['PLATFORM_DOMAIN', 'IDENTITY_ORG']);

// ── Catalogue copy ───────────────────────────────────────────────────────────

/**
 * Titles and one-line descriptions in English and German, read from the
 * website's translations so the assistant explains a module in the same words
 * the catalogue does. Best effort: a key it cannot find falls back to the
 * registry title, and the assistant works without the site's sources at all.
 */
export function readCopy(root = REPO_ROOT) {
  /** @type {Record<'en'|'de', Record<string, string>>} */
  const copy = { en: {}, de: {} };
  const file = join(root, 'src', 'i18n', 'translations.ts');
  if (!existsSync(file)) return copy;
  const text = readFileSync(file, 'utf8');
  const split = text.search(/\n\s{2}de:\s*\{/);
  const parts = split < 0 ? { en: text, de: '' } : { en: text.slice(0, split), de: text.slice(split) };
  const entry = /'((?:mod|svc)\.[a-z0-9-]+\.(?:title|body|task|purpose))':\s*(['`])((?:\\.|(?!\2)[^\\])*)\2/g;
  for (const lang of /** @type {const} */ (['en', 'de'])) {
    for (const m of parts[lang].matchAll(entry)) copy[lang][m[1]] = m[3].replace(/\\(.)/g, '$1');
  }
  return copy;
}

function slugOfModule(mod) {
  return mod.slug;
}
function slugOfService(service) {
  return service.id.replace(/^ps-\d+-/, '');
}

export function catalogue(copy = readCopy()) {
  const pick = (key) => ({ en: copy.en[key] ?? '', de: copy.de[key] ?? copy.en[key] ?? '' });
  return {
    languages,
    modules: allModules.map((mod) => ({
      id: mod.id,
      n: mod.n,
      label: mod.label,
      title: { en: copy.en[`mod.${slugOfModule(mod)}.title`] ?? mod.title, de: copy.de[`mod.${slugOfModule(mod)}.title`] ?? mod.title },
      body: pick(`mod.${slugOfModule(mod)}.body`),
      task: pick(`mod.${slugOfModule(mod)}.task`),
      constraints: mod.constraints,
      // What the module brings into a stack, PS-15's PS-04 included — the form
      // offers a model on this server only when PS-04 is among them.
      services: stackServicesOf(mod).map((s) => s.id),
    })),
    services: allServices.map((service) => ({
      id: service.id,
      n: service.n,
      label: service.label,
      title: { en: copy.en[`svc.${slugOfService(service)}.title`] ?? service.label, de: copy.de[`svc.${slugOfService(service)}.title`] ?? service.label },
      purpose: pick(`svc.${slugOfService(service)}.purpose`),
      tickDriven: service.tickDriven,
    })),
  };
}

// ── Where it runs ────────────────────────────────────────────────────────────

/**
 * In its own image (deploy/setup.Dockerfile) the assistant has no repository
 * to build from, no Docker and no host paths: it writes into the one folder
 * mounted at /stacks, and the stacks it writes pull the release images of its
 * own version. Read per call, not at import, so the tests can switch it.
 */
export function mode() {
  const container = process.env.SETUP_IN_CONTAINER === '1';
  return {
    container,
    stacksRoot: resolve(process.env.SETUP_STACKS_DIR || (container ? '/stacks' : join(REPO_ROOT, 'customers'))),
    // The version this image was built as: the release a stack it writes runs.
    imageVersion: process.env.SETUP_IMAGE_VERSION || '',
    // What /stacks is on the host, only to show the operator paths they can use.
    hostDir: process.env.SETUP_HOST_DIR || '',
  };
}

// ── Options from the form ────────────────────────────────────────────────────

/** Where a stack goes when the form leaves the folder blank: <stacks folder>/<slug>. */
export function defaultOut(customer) {
  return join(mode().stacksRoot, customer || 'new-customer');
}

/**
 * The form's fields as provision.mjs's own argv, so the assistant accepts
 * exactly what the command line accepts and refuses it with the same words.
 */
export function argvOf(form) {
  const argv = [];
  const add = (flag, value) => {
    if (value !== undefined && value !== null && String(value).trim() !== '') argv.push(flag, String(value).trim());
  };
  add('--customer', form.customer);
  add('--modules', Array.isArray(form.modules) ? form.modules.join(',') : form.modules);
  add('--domain', form.domain);
  add('--out', form.out || defaultOut(form.customer));
  add('--org', form.org);
  add('--acme-email', form.acmeEmail);
  // The internet is the default and needs no flag; only a choice is passed on.
  if (form.network && form.network !== 'public') add('--network', form.network);
  add('--tls', form.tls);
  add('--bind', form.bind);
  if (form.mail && form.mail !== 'none') add('--mail', form.mail);
  add('--language', form.language);
  add('--owner-email', form.ownerEmail);
  add('--source-db', form.sourceDb);
  add('--browsers', form.browsers);
  add('--image-version', form.imageVersion);
  add('--image-registry', form.imageVersion ? form.imageRegistry : '');
  add('--image-digests', form.imageVersion ? form.imageDigests : '');
  if (form.offline === true) argv.push('--offline');
  if (form.allServices) argv.push('--all-services');
  add('--local-model', form.localModel);
  if (form.localModel && form.localModelGpu) argv.push('--local-model-gpu');
  return argv;
}

/** Which form field an error from provision.mjs is about. */
function fieldOf(message) {
  const flag = /--([a-z-]+)/.exec(message)?.[1];
  const map = { customer: 'customer', modules: 'modules', domain: 'domain', out: 'out', org: 'org', 'acme-email': 'acmeEmail', 'owner-email': 'ownerEmail', 'source-db': 'sourceDb', browsers: 'browsers', 'image-version': 'imageVersion', 'image-registry': 'imageRegistry', 'image-digests': 'imageDigests', 'local-model': 'localModel', 'local-model-gpu': 'localModel', network: 'network', tls: 'tls', bind: 'bind', mail: 'mail', language: 'language', offline: 'offline' };
  if (flag && map[flag]) return map[flag];
  if (/^module "/.test(message) || /unknown module/i.test(message)) return 'modules';
  if (/^ACME_EMAIL/.test(message)) return 'acmeEmail';
  if (/^OWNER_EMAIL/.test(message)) return 'ownerEmail';
  const setting = /^([A-Z][A-Z0-9_]+) /.exec(message)?.[1];
  return setting ? `setting:${setting}` : null;
}

function asFormError(err) {
  if (err instanceof ProvisionError || err instanceof Error) {
    const message = err.message.split('\n\n')[0];
    return { field: fieldOf(message), message };
  }
  throw err;
}

/** What is in a folder: nothing, a stack this generator wrote, or something else. */
export function folderState(dir) {
  if (!existsSync(dir)) return 'missing';
  if (!statSync(dir).isDirectory()) return 'file';
  const entries = readdirSync(dir);
  // Only certs/: the IT put the company's certificate there first — the
  // stack is written around it, as provision.mjs does.
  if (entries.every((name) => name === CERT_DIR)) return 'empty';
  return entries.includes('manifest.json') ? 'stack' : 'other';
}

/**
 * A rough memory figure for the host: ~90 MB a process, PS-13's own ceiling,
 * the model engine's ceiling, 0.5 GB for the OS. The engine's share dwarfs
 * the rest — an 18-module stack is ~2.5 GB, one small model 5–8.5 GB — so it
 * is counted at its ceiling, not guessed down.
 */
export function memoryEstimate(plan, browsers) {
  const processes = plan.modules.length + plan.services.filter(({ service }) => service.id !== 'ps-13-browser').length + 1 + (plan.needsTicker ? 1 : 0);
  const browser = plan.services.some(({ service }) => service.id === 'ps-13-browser') ? browserMemoryMb(browsers) : 0;
  const engine = plan.localModel?.memoryMb ?? 0;
  const mb = 512 + processes * 90 + browser + engine;
  const recommendGb = [2, 4, 8, 16, 32].find((gb) => gb * 1024 >= mb * 1.25) ?? 64;
  return { mb, recommendGb, processes };
}

/** Packages smoke-stack.mjs boots from source, and whether `npm ci` ran in them. */
export function packagesOf(plan) {
  const list = [
    { dir: 'platform/clients', build: true },
    ...plan.services.map(({ service }) => ({ dir: `platform/${service.id}`, build: false })),
    ...plan.modules.map(({ mod }) => ({ dir: `modules/${mod.id}`, build: false })),
  ];
  return list.map((p) => ({ ...p, installed: existsSync(join(REPO_ROOT, p.dir, 'node_modules')) && (!p.build || existsSync(join(REPO_ROOT, p.dir, 'dist'))) }));
}

/**
 * Every field's own complaint at once, so the form can mark all of them —
 * parseArgs stops at the first. Each field is checked by parseArgs itself,
 * the others filled with values it accepts: one rule, the generator's.
 */
export function fieldErrors(form) {
  const valid = { customer: 'x', domain: 'example.com', modules: [allModules[0].id], out: 'x' };
  const errors = [];
  // Whether a name may have a public certificate depends on where the
  // certificate comes from, so the domain is judged with the network and
  // certificate source chosen — when those are valid on their own.
  const reach = { network: form.network, tls: form.tls };
  let reachValid = true;
  try {
    parseArgs(argvOf({ ...valid, domain: 'example.internal', ...reach }));
  } catch {
    reachValid = false;
  }
  for (const field of ['customer', 'domain', 'org', 'browsers', 'imageVersion', 'imageRegistry', 'imageDigests', 'localModel', 'network', 'tls', 'bind', 'mail', 'language']) {
    const value = form[field];
    if (field !== 'customer' && field !== 'domain' && (value === undefined || value === null || value === '')) continue;
    if ((field === 'imageRegistry' || field === 'imageDigests') && !form.imageVersion) continue;
    // The digest list is read against the version and registry it must match.
    const context =
      field === 'imageRegistry'
        ? { imageVersion: '1.0.0' }
        : field === 'imageDigests'
          ? { imageVersion: form.imageVersion, imageRegistry: form.imageRegistry }
          : field === 'domain' && (reachValid || form.network === 'internal')
            ? reachValid ? reach : { network: 'internal', tls: 'internal' }
            : field === 'network'
              ? // Judged on its own: a private name on the internet is the domain's error, said above.
                value === 'internal' ? { tls: form.tls || 'internal', domain: 'example.internal' } : { tls: form.tls }
              : field === 'tls'
                ? { network: form.network, domain: 'example.internal' }
                : field === 'bind'
                  ? { network: 'internal', tls: 'internal' }
                  : {};
    try {
      parseArgs(argvOf({ ...valid, ...context, [field]: value }));
    } catch (err) {
      const message = err.message.split('\n\n')[0];
      // A name only a network knows is fine — on the internet it is not. The
      // network is chosen steps after the domain, so that is where it is said.
      errors.push({ field: field === 'domain' && /exists only inside a network/.test(message) ? 'network' : field, message });
    }
  }
  // Offline is judged with the release and certificate chosen, which it depends on;
  // with no certificate source yet, that error is already said at the source.
  if (form.offline === true && !(form.network === 'internal' && !form.tls)) {
    try {
      parseArgs(argvOf({ ...valid, imageVersion: form.imageVersion, network: form.network, tls: form.tls, domain: form.network === 'internal' ? 'example.internal' : 'example.com', offline: true }));
    } catch (err) {
      errors.push({ field: 'offline', message: err.message.split('\n\n')[0] });
    }
  }
  if (form.network === 'internal' && !form.tls) errors.push({ field: 'tls', message: 'in the company network, choose where the certificate comes from: the company\u2019s own, or Caddy\u2019s own authority' });
  const modules = Array.isArray(form.modules) ? form.modules : [];
  if (modules.length === 0) errors.push({ field: 'modules', message: 'select at least one module' });
  const unknown = modules.filter((id) => !allModules.some((m) => m.id === id));
  if (unknown.length > 0) errors.push({ field: 'modules', message: `unknown module ${unknown.join(', ')}` });
  if (form.acmeEmail && !/^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(String(form.acmeEmail).trim())) {
    errors.push({ field: 'acmeEmail', message: `"${form.acmeEmail}" is not an email address` });
  }
  if (form.ownerEmail && !/^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(String(form.ownerEmail).trim())) {
    errors.push({ field: 'ownerEmail', message: `"${form.ownerEmail}" is not an email address` });
  }
  const { container, stacksRoot } = mode();
  if (container) {
    // Nothing to build from in the image: a stack it writes must pull a release.
    if (!form.imageVersion) errors.push({ field: 'imageVersion', message: 'a release version is required here — the container has no repository to build from' });
    // Only the mounted folder survives the container; anything else is gone with it.
    const out = resolve(form.out || defaultOut(form.customer));
    if (out !== stacksRoot && !out.startsWith(`${stacksRoot}/`)) errors.push({ field: 'out', message: `the folder must be inside ${stacksRoot}, the folder mounted from your computer` });
    // …and the only files it can read are in there too.
    const digests = form.imageDigests ? resolve(form.imageDigests) : null;
    if (digests && !digests.startsWith(`${stacksRoot}/`)) errors.push({ field: 'imageDigests', message: `put the digest list into the mounted folder (${stacksRoot}) first` });
  }
  return errors;
}

/**
 * Validate the form and plan the stack — everything the page shows before a
 * single file is written. Secrets are not generated here (the plan is thrown
 * away); they are minted once, by `generate`.
 */
export function previewOf(form) {
  const fields = fieldErrors(form);
  if (fields.length > 0) return { ok: false, errors: fields };
  let options;
  try {
    options = parseArgs(argvOf(form));
  } catch (err) {
    return { ok: false, errors: [asFormError(err)] };
  }
  let plan;
  try {
    plan = planStack(options, { secret: () => 'preview' });
  } catch (err) {
    return { ok: false, errors: [asFormError(err)] };
  }
  const out = resolve(options.out);
  const selected = new Set(options.moduleIds);
  const neededBy = (serviceId) =>
    plan.modules.filter(({ mod }) => stackServicesOf(mod).some((s) => s.id === serviceId) && (serviceId !== 'ps-01-identity' || mod.constraints.supportsSso)).map(({ mod }) => mod.n);
  const settings = Object.keys(plan.settings)
    .filter((name) => !DERIVED_SETTINGS.has(name))
    .map((name) => ({ name, hint: PLACEHOLDER_HINTS[name] ?? '', required: plan.settings[name] === PLACEHOLDER }));
  const state = folderState(out);
  return {
    ok: true,
    errors: [],
    plan: {
      customer: plan.customer,
      org: plan.org,
      domain: plan.domain,
      out,
      folder: state,
      hasEnv: existsSync(join(out, '.env')),
      modules: plan.modules.map(({ mod, url, subdomain, sourceOf, sourceViewsOnly }) => ({
        id: mod.id,
        n: mod.n,
        url,
        subdomain,
        sourceOf,
        sourceViewsOnly,
        hasAdmin: mod.env.secrets.includes('ADMIN_PASSWORD'),
      })),
      services: plan.services.map(({ service }) => ({ id: service.id, n: service.n, label: service.label, neededBy: neededBy(service.id) })),
      ticker: plan.needsTicker ? plan.tickTargets.map((s) => s.n) : [],
      bridges: plan.modules.flatMap(({ mod, peers }) => peers.map((peer) => ({ from: mod.n, to: allModules.find((m) => m.id === peer.id)?.n ?? peer.id }))),
      settings,
      dns: hostNamesOf(plan),
      network: plan.network,
      tls: plan.tls,
      bind: plan.bind,
      certificate: {
        ...checkStackCertificate(plan, out),
        dir: join(out, CERT_DIR),
        cert: join(out, CERT_FILE),
        key: join(out, KEY_FILE),
        root: join(out, CADDY_ROOT_FILE),
      },
      acceptsSource: plan.modules.filter(({ mod }) => mod.constraints.acceptsSourceDb).map(({ mod }) => mod.id),
      sourceCandidates: plan.modules.filter(({ mod }) => !mod.constraints.acceptsSourceDb && selected.has(mod.id)).map(({ mod }) => ({ id: mod.id, n: mod.n, views: mod.constraints.publishesReportViews })),
      hasBrowser: plan.services.some(({ service }) => service.id === 'ps-13-browser'),
      browsers: options.browsers,
      // AI on this server is offered only where PS-04 runs: it is PS-14's only caller.
      hasAi: plan.services.some(({ service }) => service.id === 'ps-04-ai-platform'),
      // Only PS-03 sends mail; without it the choice would change nothing.
      hasMail: plan.services.some(({ service }) => service.id === 'ps-03-notification-hub'),
      mail: plan.mail,
      localModel: plan.localModel,
      localModels: LOCAL_MODELS,
      images: plan.images,
      memory: memoryEstimate(plan, options.browsers),
      packages: packagesOf(plan),
    },
  };
}

/**
 * Write the stack. Re-provisioning into a stack folder needs `overwrite`, and
 * then carries every secret over unless the operator explicitly asked for
 * fresh ones — the default that cannot lose a bank key.
 */
export function generate(form, { overwrite = false, keepSecrets = true, settings = {} } = {}) {
  const options = parseArgs(argvOf(form));
  let plan = planStack(options);
  const out = resolve(options.out);
  const state = folderState(out);
  if (state === 'file') throw new ProvisionError(`${out} is a file, not a folder`);
  if ((state === 'stack' || state === 'other') && !overwrite) {
    throw new ProvisionError(`${out} is not empty — confirm that it may be overwritten`);
  }
  let kept = [];
  const envPath = join(out, '.env');
  if (overwrite && keepSecrets && existsSync(envPath)) {
    const carried = carryOver(plan, readFileSync(envPath, 'utf8'));
    plan = carried.plan;
    kept = carried.kept;
  }
  // A pinned stack stays pinned while its release does (provision.mjs carryDigests).
  const manifestPath = join(out, 'manifest.json');
  if (overwrite && existsSync(manifestPath)) {
    plan = carryDigests(plan, readFileSync(manifestPath, 'utf8')).plan;
  }
  plan = fillSettings(plan, settings);
  const written = writeStack(plan, out, { force: overwrite });
  return {
    dir: written.dir,
    files: written.files,
    kept: kept.length,
    fresh: Object.keys(plan.secrets).length - kept.length,
    placeholders: plan.placeholders,
    credentials: plan.modules
      .filter(({ mod }) => mod.env.secrets.includes('ADMIN_PASSWORD'))
      .map(({ mod, url, prefix }) => ({ id: mod.id, n: mod.n, title: mod.title, url, user: 'admin', password: plan.secrets[`${prefix}ADMIN_PASSWORD`] })),
    // The first owner PS-01 creates on its first start: the sign-in for every SSO module.
    pinned: plan.images?.digests ? plan.images.version : null,
    owner: plan.settings.OWNER_EMAIL ? { email: plan.settings.OWNER_EMAIL, password: plan.secrets.PS01_OWNER_PASSWORD } : null,
    sso: plan.modules.filter(({ mod }) => mod.constraints.supportsSso).map(({ mod }) => mod.n),
    org: plan.org,
  };
}

/** A generated stack read back into the form, to change it (a module added). */
export function loadStack(dir) {
  const abs = resolve(dir);
  const manifestPath = join(abs, 'manifest.json');
  if (!existsSync(manifestPath)) throw new ProvisionError(`${abs} has no manifest.json — not a stack this generator wrote`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const env = existsSync(join(abs, '.env')) ? parseDotEnv(readFileSync(join(abs, '.env'), 'utf8')) : {};
  const compose = existsSync(join(abs, 'docker-compose.yml')) ? readFileSync(join(abs, 'docker-compose.yml'), 'utf8') : '';
  const browsers = /BROWSER_MAX_SESSIONS:\s*['"]?(\d+)/.exec(compose)?.[1];
  const form = {
    customer: manifest.customer,
    org: manifest.identityOrg === manifest.customer ? '' : manifest.identityOrg,
    domain: manifest.domain,
    acmeEmail: env.ACME_EMAIL && env.ACME_EMAIL !== PLACEHOLDER ? env.ACME_EMAIL : '',
    ownerEmail: env.OWNER_EMAIL ?? '',
    modules: manifest.modules.map((m) => m.id),
    sourceDb: manifest.modules.find((m) => m.sourceDb)?.sourceDb ?? '',
    browsers: browsers ? Number(browsers) : undefined,
    allServices: manifest.allServices === true,
    localModel: manifest.localModel?.id ?? '',
    localModelGpu: manifest.localModel?.gpu === true,
    imageVersion: manifest.images?.version ?? '',
    imageRegistry: manifest.images?.registry ?? '',
    // A stack from before the company-network profile ran on the internet.
    network: manifest.network ?? 'public',
    tls: manifest.network === 'internal' || (manifest.tls && manifest.tls !== 'acme') ? manifest.tls : '',
    bind: manifest.bind ?? '',
    // A stack from before the choice sent no mail.
    mail: manifest.mail ?? 'none',
    // …and one from before the language wrote English.
    language: manifest.language ?? languages[0].code,
    offline: manifest.offline === true,
    out: abs,
  };
  /** @type {Record<string, string>} */
  const settings = {};
  for (const [name, value] of Object.entries(env)) {
    if (/^(SELLER_|ACME_EMAIL$)/.test(name) || (manifest.placeholders ?? []).includes(name)) {
      if (value !== PLACEHOLDER) settings[name] = value;
    }
  }
  // Module-scoped required settings (MODxx_FOO) are the ones the generator lists as settings.
  const preview = previewOf(form);
  if (preview.ok) {
    for (const { name } of preview.plan.settings) if (env[name] && env[name] !== PLACEHOLDER) settings[name] = env[name];
  }
  return { form, settings };
}

/** Stacks under <repo>/customers, newest first — the "continue where you left off" list. */
export function listStacks(root = mode().stacksRoot) {
  if (!existsSync(root)) return [];
  const out = [];
  for (const name of readdirSync(root)) {
    const manifestPath = join(root, name, 'manifest.json');
    if (!existsSync(manifestPath)) continue;
    try {
      const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
      out.push({ dir: join(root, name), customer: m.customer, domain: m.domain, modules: m.modules.map((x) => x.n), generatedAt: m.generatedAt });
    } catch {
      // A half-written or hand-edited manifest is not offered; the CLI still reaches it.
    }
  }
  return out.sort((a, b) => String(b.generatedAt).localeCompare(String(a.generatedAt)));
}

// ── Backups ──────────────────────────────────────────────────────────────────

function stackDirOf(dir) {
  const abs = resolve(String(dir ?? ''));
  if (!existsSync(join(abs, 'manifest.json'))) throw new ProvisionError(`${abs} is not a generated stack (no manifest.json)`);
  return abs;
}

/**
 * The nightly line for root's crontab. A stack on release images carries its
 * own backup.sh (Docker only, provision.mjs renderBackupScript); one built
 * from the checkout runs the repository's. In the container the folder's path
 * on the server is not known here, so the line says where it goes.
 */
function cronOf(abs) {
  const manifest = join(abs, 'manifest.json');
  const images = existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).images;
  if (!images) return `0 2 * * *  ${join(HERE, 'backup.sh')} ${abs} >> ${join(abs, 'backup.log')} 2>&1`;
  const dir = mode().container ? '/<Ordner-auf-dem-Server>' : abs;
  return `0 2 * * *  ${dir}/backup.sh run >> ${dir}/backup.log 2>&1\n0 5 * * 0  ${dir}/backup.sh verify >> ${dir}/backup.log 2>&1`;
}

export function readBackup(dir) {
  const abs = stackDirOf(dir);
  const file = join(abs, BACKUP_CONFIG);
  const values = { ...BACKUP_KEYS, ...(existsSync(file) ? parseEnvFile(readFileSync(file, 'utf8')) : {}) };
  return {
    targets: values.BACKUP_TARGETS.split(/\s+/).filter((t) => t && t !== PLACEHOLDER),
    passphrase: values.BACKUP_PASSPHRASE === PLACEHOLDER ? '' : values.BACKUP_PASSPHRASE,
    passphraseFile: values.BACKUP_PASSPHRASE_FILE,
    keep: { daily: values.BACKUP_KEEP_DAILY, weekly: values.BACKUP_KEEP_WEEKLY, monthly: values.BACKUP_KEEP_MONTHLY, local: values.BACKUP_KEEP_LOCAL },
    alertUrl: values.BACKUP_ALERT_URL,
    heartbeatUrl: values.BACKUP_HEARTBEAT_URL,
    sftpIdentity: values.BACKUP_SFTP_IDENTITY,
    s3: { endpoint: values.BACKUP_S3_ENDPOINT, region: values.BACKUP_S3_REGION, accessKeyId: values.BACKUP_S3_ACCESS_KEY_ID, secretAccessKey: values.BACKUP_S3_SECRET_ACCESS_KEY },
    cron: cronOf(abs),
    minPassphrase: MIN_PASSPHRASE,
  };
}

/**
 * Write backup.env from the form, then read it back through loadConfig — the
 * same parser the nightly run uses — and put the old file back if it refuses.
 * The passphrase is never replaced here: it opens every archive already made.
 */
export function saveBackup(dir, input) {
  const abs = stackDirOf(dir);
  const file = join(abs, BACKUP_CONFIG);
  const before = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const current = { ...BACKUP_KEYS, ...(before ? parseEnvFile(before) : {}) };
  const line = (v) => {
    const s = String(v ?? '').trim();
    if (/[\r\n]/.test(s)) throw new ConfigError('a backup setting must be a single line');
    return s;
  };
  const targets = (Array.isArray(input.targets) ? input.targets : []).map(line).filter(Boolean);
  if (targets.some((t) => /\s/.test(t))) throw new ConfigError('a backup target may not contain spaces');
  const values = {
    ...current,
    BACKUP_TARGETS: targets.join(' '),
    BACKUP_KEEP_DAILY: line(input.keep?.daily ?? current.BACKUP_KEEP_DAILY),
    BACKUP_KEEP_WEEKLY: line(input.keep?.weekly ?? current.BACKUP_KEEP_WEEKLY),
    BACKUP_KEEP_MONTHLY: line(input.keep?.monthly ?? current.BACKUP_KEEP_MONTHLY),
    BACKUP_KEEP_LOCAL: line(input.keep?.local ?? current.BACKUP_KEEP_LOCAL),
    BACKUP_ALERT_URL: line(input.alertUrl),
    BACKUP_HEARTBEAT_URL: line(input.heartbeatUrl),
    BACKUP_SFTP_IDENTITY: line(input.sftpIdentity),
    BACKUP_S3_ENDPOINT: line(input.s3?.endpoint),
    BACKUP_S3_REGION: line(input.s3?.region),
    BACKUP_S3_ACCESS_KEY_ID: line(input.s3?.accessKeyId),
    BACKUP_S3_SECRET_ACCESS_KEY: line(input.s3?.secretAccessKey),
  };
  if (!values.BACKUP_PASSPHRASE || values.BACKUP_PASSPHRASE === PLACEHOLDER) values.BACKUP_PASSPHRASE = randomBytes(24).toString('base64url');
  writeFileSync(file, renderConfig(values), { mode: 0o600 });
  chmodSync(file, 0o600);
  try {
    loadConfig(abs, {});
  } catch (err) {
    if (before === null) unlinkSync(file);
    else writeFileSync(file, before, { mode: 0o600 });
    throw err;
  }
  return readBackup(abs);
}

// ── Jobs: long-running commands whose output streams into the page ───────────

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/**
 * The commands the page may start, each a fixed program with fixed arguments
 * around a stack folder that must hold a manifest. Nothing the page sends is
 * ever passed to a shell.
 */
export function commandsFor(kind, dir) {
  // The image holds no Docker, no npm and no repository to boot from source;
  // the page shows the commands to run on the host instead.
  if (mode().container) throw new ProvisionError('commands are not run from the setup container — run them on the host');
  const abs = stackDirOf(dir);
  const node = process.execPath;
  // npm is npm.cmd on Windows, which Node only starts through a shell; the
  // arguments are fixed strings, so the shell has nothing of ours to parse.
  const npm = process.platform === 'win32' ? { cmd: 'npm.cmd', shell: true } : { cmd: 'npm', shell: false };
  switch (kind) {
    case 'install': {
      const manifest = JSON.parse(readFileSync(join(abs, 'manifest.json'), 'utf8'));
      const dirs = ['platform/clients', ...manifest.services.map((s) => `platform/${s.id}`), ...manifest.modules.map((m) => `modules/${m.id}`)];
      // The clients package first: modules copy it (a file: link), dist included,
      // so a module installed before it is built gets a copy without dist/.
      // Only rebuilt when something is left to install.
      const missing = dirs.filter((d) => !existsSync(join(REPO_ROOT, d, 'node_modules')) || (d === 'platform/clients' && !existsSync(join(REPO_ROOT, d, 'dist'))));
      const steps = [];
      for (const d of dirs) {
        const cwd = join(REPO_ROOT, d);
        if (d === 'platform/clients' ? missing.length === 0 : !missing.includes(d)) continue;
        steps.push({ label: `npm ci  (${d})`, cmd: npm.cmd, args: ['ci', '--no-audit', '--no-fund'], cwd, shell: npm.shell });
        if (d === 'platform/clients') steps.push({ label: `npm run build  (${d})`, cmd: npm.cmd, args: ['run', 'build'], cwd, shell: npm.shell });
      }
      return steps;
    }
    case 'smoke':
      return [{ label: 'smoke-stack', cmd: node, args: [join(HERE, 'smoke-stack.mjs'), '--manifest', join(abs, 'manifest.json')], cwd: REPO_ROOT }];
    case 'backup-check':
      return [{ label: 'backup check', cmd: node, args: [join(HERE, 'backup.mjs'), 'check', abs], cwd: REPO_ROOT }];
    case 'compose-up': {
      // A stack on release images pulls them; one without builds from this checkout.
      const manifest = JSON.parse(readFileSync(join(abs, 'manifest.json'), 'utf8'));
      // Offline the images are loaded from the bundle; compose must not reach for a registry.
      if (manifest.offline) return [{ label: 'docker compose up -d', cmd: 'docker', args: ['compose', 'up', '-d'], cwd: abs }];
      if (manifest.images) {
        return [
          { label: 'docker compose pull', cmd: 'docker', args: ['compose', 'pull'], cwd: abs },
          { label: 'docker compose up -d', cmd: 'docker', args: ['compose', 'up', '-d'], cwd: abs },
        ];
      }
      return [{ label: 'docker compose up -d --build', cmd: 'docker', args: ['compose', 'up', '-d', '--build'], cwd: abs }];
    }
    case 'bundle':
      return [{ label: 'bundle create', cmd: node, args: [join(HERE, 'bundle.mjs'), 'create', '--stack', abs, '--force'], cwd: REPO_ROOT }];
    case 'compose-ps':
      return [{ label: 'docker compose ps', cmd: 'docker', args: ['compose', 'ps'], cwd: abs }];
    default:
      throw new ProvisionError(`unknown job "${kind}"`);
  }
}

class Jobs {
  constructor() {
    /** @type {Map<string, {id: string, kind: string, lines: string[], done: boolean, code: number | null, child: import('node:child_process').ChildProcess | null}>} */
    this.all = new Map();
    this.running = null;
  }

  start(kind, steps) {
    if (this.running && !this.running.done) throw Object.assign(new Error('another command is still running — wait for it to finish'), { status: 409 });
    const job = { id: randomBytes(6).toString('hex'), kind, lines: [], done: false, code: null, child: null };
    this.all.set(job.id, job);
    this.running = job;
    const push = (text) => {
      for (const l of text.replace(ANSI, '').split(/\r?\n/)) if (l.trim() !== '') job.lines.push(l);
      if (job.lines.length > 5000) job.lines.splice(0, job.lines.length - 5000);
    };
    const runStep = (i) => {
      if (i >= steps.length) {
        job.done = true;
        job.code = 0;
        if (steps.length === 0) push('Nothing to do.');
        return;
      }
      const step = steps[i];
      push(`$ ${step.label}`);
      const child = spawn(step.cmd, step.args, {
        cwd: step.cwd,
        shell: step.shell === true,
        env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
        windowsHide: true,
      });
      job.child = child;
      child.stdout.on('data', (d) => push(d.toString()));
      child.stderr.on('data', (d) => push(d.toString()));
      child.on('error', (err) => {
        push(`! ${err.code === 'ENOENT' ? `${step.cmd} is not installed or not on the PATH` : err.message}`);
        job.done = true;
        job.code = 127;
      });
      child.on('close', (code) => {
        if (job.done) return;
        if (code !== 0) {
          push(`! exited with code ${code}`);
          job.done = true;
          job.code = code ?? 1;
          return;
        }
        runStep(i + 1);
      });
    };
    runStep(0);
    return job;
  }
}

// ── Environment ──────────────────────────────────────────────────────────────

function probe(cmd, args) {
  try {
    const r = spawnSync(cmd, args, { timeout: 8000, encoding: 'utf8', windowsHide: true });
    return r.status === 0 ? (r.stdout || r.stderr).trim().split('\n')[0] : null;
  } catch {
    return null;
  }
}

export function environment() {
  const major = Number(process.versions.node.split('.')[0]);
  const m = mode();
  return {
    platform: process.platform,
    node: { version: process.versions.node, ok: major >= 22 },
    docker: m.container ? null : probe('docker', ['compose', 'version']),
    container: m.container,
    imageVersion: m.imageVersion,
    hostDir: m.hostDir,
    repo: REPO_ROOT,
    imageRegistry: DEFAULT_IMAGE_REGISTRY,
    defaultsDir: m.stacksRoot,
  };
}

// ── Status ───────────────────────────────────────────────────────────────────

/**
 * Whether each URL answers /api/health — the stack's status as a browser sees
 * it, through DNS, TLS and Caddy, with no access to Docker. That is the
 * point: the assistant never holds the Docker socket (which would be control
 * of the host), so what it can say is what anyone on the internet can see.
 */
/**
 * @param {{ n: string, url: string }[]} targets
 * @param {{ timeoutMs?: number, ca?: string }} [options] `ca`: a root to trust beside the system's
 */
export async function checkHealth(targets, { timeoutMs = 6000, ca } = {}) {
  return Promise.all(
    targets.map(async ({ n, url }) => {
      // A stack in the company network is signed by an authority Node does
      // not know: trust exactly that one in addition — never switch the
      // check off, which would report a stack healthy that no browser opens.
      if (ca && url.startsWith('https://')) return healthOverHttps(n, url, ca, timeoutMs);
      try {
        const res = await fetch(`${url.replace(/\/$/, '')}/api/health`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
        return { n, url, ok: res.ok, status: res.status };
      } catch (err) {
        const cause = /** @type {any} */ (err)?.cause?.code ?? /** @type {any} */ (err)?.name ?? 'error';
        return { n, url, ok: false, status: null, error: String(cause) };
      }
    }),
  );
}

function healthOverHttps(n, url, ca, timeoutMs) {
  return new Promise((done) => {
    const req = httpsGet(`${url.replace(/\/$/, '')}/api/health`, { ca: [...rootCertificates, ca], timeout: timeoutMs }, (res) => {
      res.resume();
      const status = res.statusCode ?? 0;
      done({ n, url, ok: status >= 200 && status < 300, status });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TimeoutError' })));
    req.on('error', (err) => done({ n, url, ok: false, status: null, error: String(/** @type {any} */ (err).code ?? 'error') }));
  });
}

/**
 * The authority a company-network stack is signed by, as the stack folder
 * holds it: Caddy's own root, or the company's root put beside its
 * certificate. Undefined on the internet, where the system's roots do.
 */
export function trustedRootOf(dir) {
  const abs = stackDirOf(dir);
  for (const file of [CADDY_ROOT_FILE, COMPANY_CA_FILE]) {
    const path = join(abs, file);
    if (existsSync(path)) return readFileSync(path, 'utf8');
  }
  return undefined;
}

export function statusTargets(dir) {
  const manifest = JSON.parse(readFileSync(join(stackDirOf(dir), 'manifest.json'), 'utf8'));
  return manifest.modules.map((m) => ({ n: m.n, url: m.url }));
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
  });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

function readJson(req) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('request too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolveBody(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(Object.assign(new Error('body is not JSON'), { status: 422 }));
      }
    });
    req.on('error', reject);
  });
}

function sameToken(given, token) {
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The request handler, separate from listen() so the tests can drive it. */
export function createSetupServer({ token = randomBytes(24).toString('hex'), copy = readCopy() } = {}) {
  const jobs = new Jobs();
  const cat = catalogue(copy);
  let port = 0;

  const server = createServer(async (req, res) => {
    try {
      // DNS rebinding: a hostile page whose name resolves to 127.0.0.1 would
      // reach this server as same-origin. Only our own host names are served.
      // Any port: published from a container, the browser's port is the
      // host's, not the one listened on. The name must still be loopback, so
      // a request by LAN address or by a rebinding domain is refused.
      const host = String(req.headers.host ?? '');
      if (!/^(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(host)) {
        return send(res, 421, { error: 'unexpected Host header' });
      }
      const url = new URL(req.url ?? '/', `http://${host}`);
      if (!url.pathname.startsWith('/api/')) {
        const file = STATIC[url.pathname];
        if (!file || req.method !== 'GET') return send(res, 404, { error: 'not found' });
        return send(res, 200, readFileSync(join(UI_DIR, file[0]), 'utf8'), file[1]);
      }
      if (!sameToken(req.headers['x-setup-token'], token)) return send(res, 401, { error: 'missing or wrong setup token — open the link the assistant printed' });
      if (req.method === 'POST' && !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
        return send(res, 415, { error: 'send JSON' });
      }
      const body = req.method === 'POST' ? await readJson(req) : {};
      const route = `${req.method} ${url.pathname}`;
      switch (route) {
        case 'GET /api/catalogue':
          return send(res, 200, { ...cat, environment: environment(), stacks: listStacks() });
        case 'POST /api/preview':
          return send(res, 200, previewOf(body.form ?? {}));
        case 'POST /api/generate':
          try {
            return send(res, 200, generate(body.form ?? {}, { overwrite: body.overwrite === true, keepSecrets: body.keepSecrets !== false, settings: body.settings ?? {} }));
          } catch (err) {
            return send(res, 422, { error: asFormError(err).message, field: asFormError(err).field });
          }
        case 'POST /api/load':
          try {
            return send(res, 200, loadStack(body.dir));
          } catch (err) {
            return send(res, 422, { error: err.message });
          }
        case 'POST /api/backup/read':
          try {
            return send(res, 200, readBackup(body.dir));
          } catch (err) {
            return send(res, 422, { error: err.message });
          }
        case 'POST /api/backup/save':
          try {
            return send(res, 200, saveBackup(body.dir, body.backup ?? {}));
          } catch (err) {
            return send(res, 422, { error: err.message });
          }
        case 'POST /api/status':
          try {
            return send(res, 200, { results: await checkHealth(statusTargets(body.dir), { ca: trustedRootOf(body.dir) }) });
          } catch (err) {
            return send(res, 422, { error: err.message });
          }
        case 'POST /api/jobs': {
          let steps;
          try {
            steps = commandsFor(String(body.kind), body.dir);
          } catch (err) {
            return send(res, 422, { error: err.message });
          }
          const job = jobs.start(String(body.kind), steps);
          return send(res, 202, { id: job.id });
        }
        default: {
          const m = /^GET \/api\/jobs\/([a-f0-9]+)$/.exec(route);
          if (m) {
            const job = jobs.all.get(m[1]);
            if (!job) return send(res, 404, { error: 'no such job' });
            const from = Math.max(0, Number(url.searchParams.get('from')) || 0);
            return send(res, 200, { lines: job.lines.slice(from), next: job.lines.length, done: job.done, code: job.code });
          }
          return send(res, 404, { error: 'not found' });
        }
      }
    } catch (err) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      if (status === 500) console.error(err);
      return send(res, status, { error: err?.message ?? 'internal error' });
    }
  });
  server.on('listening', () => {
    const address = server.address();
    if (address && typeof address === 'object') port = address.port;
  });
  return { server, token, jobs };
}

// ── CLI ──────────────────────────────────────────────────────────────────────

function openBrowser(url) {
  const [cmd, args, extra] =
    process.platform === 'darwin'
      ? ['open', [url], {}]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '""', `"${url}"`], { windowsVerbatimArguments: true }]
        : ['xdg-open', [url], {}];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true, ...extra });
    child.on('error', () => {});
    child.unref();
  } catch {
    // No desktop (a server over SSH): the printed link is the way in.
  }
}

function main(argv) {
  let port = DEFAULT_PORT;
  let open = true;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port') {
      port = Number(argv[++i]);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port needs a number from 0 to 65535');
    } else if (argv[i] === '--no-open') open = false;
    else if (argv[i] === '--help') {
      console.log('Usage: node deploy/setup.mjs [--port <n>] [--no-open]\n\nStarts the setup assistant on 127.0.0.1 and opens it in the browser.');
      return;
    } else throw new Error(`unknown argument "${argv[i]}" — try --help`);
  }
  const { container } = mode();
  // Inside the container the port must be reachable from Docker's port
  // publishing, so it listens on every interface of the container; the
  // documented `-p 127.0.0.1:8815:8815` keeps it on the host's loopback, and
  // the Host check refuses anything that does not call it 127.0.0.1/localhost.
  const bind = container ? '0.0.0.0' : '127.0.0.1';
  if (container) open = false;
  const { server, token } = createSetupServer();
  const announce = () => {
    const address = server.address();
    const actual = address && typeof address === 'object' ? address.port : port;
    const link = `http://127.0.0.1:${actual}/?t=${token}`;
    console.log(`\n  0815software setup assistant${container ? ` ${mode().imageVersion}` : ''}\n\n  Open:  ${link}\n`);
    if (container) {
      console.log('  (If you published another port with -p, use that one in the link.)\n');
    } else {
      console.log(`  On a server without a browser, forward the port from your computer:`);
      console.log(`    ssh -L ${actual}:127.0.0.1:${actual} <server>   and open the link there.\n`);
    }
    console.log('  Stop with Ctrl+C.\n');
    if (open) openBrowser(link);
  };
  server.once('error', (err) => {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'EADDRINUSE' && port !== 0) {
      console.log(`  Port ${port} is busy — picking a free one.`);
      server.listen(0, bind, announce);
      return;
    }
    throw err;
  });
  server.listen(port, bind, announce);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // As PID 1 in a container Node gets no default signal handling: without
  // these, Ctrl+C and `docker stop` would wait for the kill timeout.
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`setup: ${err.message}`);
    process.exit(1);
  }
}
