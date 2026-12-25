import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RETENTION_PRESETS } from '../server/retention.js';
import type { DocumentDetail, DocumentEvent } from '../shared/types.js';
import { translatorFor } from '../shared/locales/index.js';
import { testModule } from './helpers/app.js';

/**
 * What is particular to this module's German (docs/LANGUAGES.md): the words of
 * the law on retention, and a history that is kept in English and shown in the
 * reader's language.
 */

async function screensIn(code: string) {
  vi.resetModules();
  vi.stubGlobal('window', { location: { href: 'https://dms.test/' }, localStorage: { getItem: () => code, setItem: () => undefined } });
  vi.stubGlobal('document', { documentElement: {} });
  await (await import('../src/i18n')).startLanguage();
  return import('../src/format');
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('the decisions on a document', () => {
  let events: DocumentEvent[];

  beforeEach(async () => {
    const m = await testModule();
    const theo = await m.login('theo');
    const matter = (await request(m.app).get('/api/matters').set('Cookie', theo)).body.matters.find((x: { role: string }) => x.role === 'owner');
    const { document } = (await m.upload(theo, matter.id, Buffer.from('a'), 'A', 'a.txt', 'text/plain')).body as { document: { id: number } };
    const { classes } = (await request(m.app).get('/api/retention-classes').set('Cookie', theo)).body as { classes: { id: number; name: string; years: number }[] };
    const call = (method: 'post' | 'put', path: string, body: object) => request(m.app)[method](`/api/documents/${document.id}/${path}`).set('Cookie', theo).send(body);
    await call('put', 'retention', { retention_class_id: classes[0]!.id, document_date: '2026-03-05' }).expect(200);
    await call('put', 'retention', { retention_class_id: null, document_date: null }).expect(200);
    await call('post', 'legal-hold', { reason: 'Link #1: an audit' }).expect(200);
    await call('post', 'shares', { days: 7, version_no: 1, password: 'secret-word', max_downloads: 3, note: 'tax adviser' }).expect(201);
    await call('post', 'shares', { days: 7, max_downloads: 1 }).expect(201);
    events = ((await request(m.app).get(`/api/documents/${document.id}`).set('Cookie', theo)).body as DocumentDetail).events;
    expect(events).toHaveLength(5);
  });

  it('are shown in German, with the reason and the note as they were typed', async () => {
    const { eventText } = await screensIn('de');
    const shown = events.map(eventText);
    expect(shown).toContainEqual(expect.stringMatching(/ \(\d+ Jahre\), datiert 05\.03\.2026$/));
    expect(shown).toContain('Keine Dokumentenart');
    expect(shown).toContain('Link #1: an audit');
    expect(shown).toContainEqual(expect.stringMatching(/^Link #\d+: Version 1, bis 08\.11\.2026, Passwort, 3 Abrufe — tax adviser$/));
    expect(shown).toContainEqual(expect.stringMatching(/^Link #\d+: aktuelle Version, bis 08\.11\.2026, 1 Abruf$/));
  });

  it('read in English as they are stored', async () => {
    const { eventText } = await screensIn('en');
    // "1 downloads" is what the row says; the screen counts better.
    expect(events.map(eventText)).toEqual(events.map((e) => e.detail.replace(/, 1 downloads$/, ', 1 download')));
  });
});

describe('the words of the law', () => {
  it('name the presets as BAO, HGB and AO do', async () => {
    const { said } = await translatorFor('de');
    expect(RETENTION_PRESETS.map((p) => said(p.name))).toEqual(['AT – Bücher, Aufzeichnungen und Belege', 'DE – Bücher, Inventare, Jahresabschlüsse', 'DE – Buchungsbelege', 'DE – Handels- und Geschäftsbriefe']);
  });

  it('say Aufbewahrungsfrist and Löschsperre, and the role a refusal names', async () => {
    const { said } = await translatorFor('de');
    expect(said('A document is past its retention period')).toBe('Die Aufbewahrungsfrist eines Dokuments ist abgelaufen');
    expect(said('The document must be kept until 2033-12-31; it may be disposed of from 2034-01-01')).toBe('Das Dokument ist bis 31.12.2033 aufzubewahren; vernichtet werden darf es ab 01.01.2034');
    expect(said('The document is on legal hold')).toBe('Für das Dokument gilt eine Löschsperre');
    expect(said('This action requires the "owner" role on this matter')).toBe('Dafür brauchen Sie in dieser Akte die Rolle „Eigentümer“');
  });
});
