/**
 * THIRD-PARTY-NOTICES.txt of a release image, written while it is built.
 *
 *   node notices.mjs <app dir> <output file>
 *
 * An image is mostly other people's software: Alpine with busybox (GPL-2.0),
 * node, npm packages, for PS-13 a whole browser and GPL fonts. Their licences
 * let us pass it on under one condition — the notice travels with it, and for
 * the GPL parts so does the way to the source. Read from what is really in the
 * image (the apk database, node_modules), so it cannot name last year's list.
 *
 * Node built-ins only: it runs inside every image before npm is removed.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RULE = '='.repeat(78);

/** Alpine's own list: one record per package, one letter per field. */
export function parseApkDb(text) {
  return text
    .split(/\n\n+/)
    .map((record) => Object.fromEntries(record.split('\n').filter((l) => /^[A-Za-z]:/.test(l)).map((l) => [l[0], l.slice(2)])))
    .filter((f) => f.P)
    .map((f) => ({ name: f.P, version: f.V ?? '', licence: f.L ?? 'not stated', url: f.U ?? '', origin: f.o ?? f.P, commit: f.c ?? '' }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

const LICENCE_FILE = /^(licen[cs]e|copying|notice|copyright)([.-].*)?$/i;

/** Every package under `node_modules`, nested ones too, with the texts it ships. */
export function npmPackages(nodeModules) {
  const found = new Map();
  const visit = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith('.')) continue;
      const path = join(dir, entry);
      if (entry.startsWith('@')) {
        visit(path);
        continue;
      }
      const manifest = join(path, 'package.json');
      if (existsSync(manifest)) {
        const { name, version, license, author, homepage, repository } = JSON.parse(readFileSync(manifest, 'utf8'));
        if (name && !name.startsWith('@0815software/') && !found.has(`${name}@${version}`)) {
          const texts = readdirSync(path)
            .filter((f) => LICENCE_FILE.test(f))
            .sort()
            .map((f) => readFileSync(join(path, f), 'utf8').trim());
          found.set(`${name}@${version}`, {
            name,
            version,
            licence: typeof license === 'string' ? license : (license?.type ?? 'not stated'),
            author: typeof author === 'string' ? author : (author?.name ?? ''),
            url: homepage ?? (typeof repository === 'string' ? repository : (repository?.url ?? '')),
            texts,
          });
        }
      }
      visit(join(path, 'node_modules'));
    }
  };
  visit(nodeModules);
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/** A copyleft licence whose binaries come with a right to the source. */
export const needsSource = (licence) => /\b(A?GPL|LGPL|MPL|EPL|CDDL)\b/i.test(licence);

/** @param {{ apk: ReturnType<typeof parseApkDb>, alpine: string, npm: ReturnType<typeof npmPackages>, node: { version: string, licence: string | null }, client: string | null, assets?: { file: string, text: string }[] }} parts */
export function renderNotices({ apk, alpine, npm, node, client, assets = [] }) {
  const copyleft = apk.filter((p) => needsSource(p.licence));
  const lines = [
    'THIRD-PARTY NOTICES',
    '',
    'The 0815software code in this image is free software under the GNU Affero',
    'General Public License, version 3 or later. Its source, with the full text of',
    'the licence in LICENSE: https://github.com/Gnadi/0815software. Whoever changes',
    'it and passes it on, or lets others use it over a network, offers them the',
    'changed source under the same licence.',
    '',
    'Everything named below is the work of others, under their own licences.',
    '',
    RULE,
    `1. ALPINE LINUX PACKAGES (${alpine || 'version not found'})`,
    RULE,
    '',
    ...apk.map((p) => `${p.name} ${p.version} — ${p.licence}${p.url ? ` — ${p.url}` : ''}`),
    '',
    'Source code',
    '-----------',
    'The packages listed again below are under licences (GPL, LGPL, MPL and their',
    'like) that give whoever receives these binaries a right to the source they were',
    'built from. Alpine publishes it, unmodified by us: the build recipe with its',
    'patches at the commit named here in https://gitlab.alpinelinux.org/alpine/aports,',
    'and the original archives at https://distfiles.alpinelinux.org/distfiles/.',
    'Whoever passes this image on takes over that duty towards the recipient; ask',
    'the party you received it from if one of these addresses stops answering.',
    '',
    ...copyleft.map((p) => `${p.name} ${p.version} — ${p.licence} — aports ${p.origin}${p.commit ? ` @ ${p.commit}` : ''}`),
    '',
    'The full text of each licence: https://spdx.org/licenses/',
    '',
    RULE,
    `2. NODE.JS ${node.version}`,
    RULE,
    '',
    node.licence ?? `https://github.com/nodejs/node/blob/${node.version}/LICENSE — Node.js and the libraries it contains.`,
    '',
    RULE,
    '3. NPM PACKAGES',
    RULE,
    '',
    ...npm.flatMap((p) => [
      `--- ${p.name} ${p.version} — ${p.licence}${p.url ? ` — ${p.url}` : ''}`,
      '',
      ...(p.texts.length > 0 ? p.texts.flatMap((t) => [t, '']) : [`(the package ships no licence text${p.author ? `; author: ${p.author}` : ''})`, '']),
    ]),
    ...(client === null ? [] : [RULE, '4. IN THE WEB INTERFACE', RULE, '', client.trim(), '']),
    ...(assets.length === 0 ? [] : [RULE, '5. FONTS AND OTHER FILES', RULE, '', ...assets.flatMap((a) => [`--- ${a.file}`, '', a.text, ''])]),
  ];
  return `${lines.join('\n')}\n`;
}

/** Licence files of what a package ships besides npm (MOD-04's fonts), found under its assets. */
export function assetLicences(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => /(^|[\\/])(OFL|LICEN[CS]E|COPYING)([.-][^\\/]*)?$/i.test(f))
    .sort()
    .map((f) => ({ file: `assets/${f.replaceAll('\\', '/')}`, text: readFileSync(join(dir, f), 'utf8').trim() }));
}

const read = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null);

/** What a build must not leave out quietly: an empty list means it was run in the wrong place. */
export function collect(app, root = '/') {
  const apkDb = read(join(root, 'lib/apk/db/installed')) ?? read(join(root, 'usr/lib/apk/db/installed'));
  if (apkDb === null) throw new Error('no apk database — notices.mjs runs inside the image');
  return {
    apk: parseApkDb(apkDb),
    alpine: (read(join(root, 'etc/alpine-release')) ?? '').trim(),
    npm: npmPackages(join(app, 'node_modules')),
    node: { version: process.version, licence: read(join(root, 'usr/local/LICENSE')) },
    client: read(join(app, 'dist/client/THIRD-PARTY-LICENSES.md')),
    assets: assetLicences(join(app, 'assets')),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [app, out] = process.argv.slice(2);
  if (!app || !out) throw new Error('usage: node notices.mjs <app dir> <output file>');
  const parts = collect(app);
  writeFileSync(out, renderNotices(parts));
  console.log(`notices: ${parts.apk.length} Alpine and ${parts.npm.length} npm packages → ${out}`);
}
