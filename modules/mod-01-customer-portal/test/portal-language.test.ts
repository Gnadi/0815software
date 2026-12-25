import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DOC_TYPES } from '../server/import.js';
import { ORDER_STATUSES } from '../shared/types.js';

/**
 * The portal is what a customer sees of the company: every status and every
 * kind of document reads in their language, while the words the ERP import
 * writes and the filter sends stay what they are.
 */
async function browser(lang: string, answer: { status: number; body: unknown } = { status: 200, body: {} }) {
  vi.resetModules();
  const asked: string[] = [];
  vi.stubGlobal('window', { location: { href: 'https://portal.example/' }, localStorage: { getItem: () => lang, setItem: () => undefined } });
  vi.stubGlobal('document', { documentElement: {} });
  vi.stubGlobal('fetch', async (path: string) => {
    asked.push(path);
    return Response.json(answer.body, { status: answer.status });
  });
  await (await import('../src/i18n')).startLanguage();
  return { asked, ...(await import('../src/api')), ...(await import('../src/format')), ...(await import('../src/components/StatusBadge')) };
}

afterEach(() => vi.unstubAllGlobals());

describe('the portal in German', () => {
  it('says every status in words and keeps the stored one for the style and the filter', async () => {
    const { StatusBadge, STATUS_LABELS } = await browser('de');
    expect(ORDER_STATUSES.map((s) => STATUS_LABELS[s])).toEqual(['EINGEGANGEN', 'BESTÄTIGT', 'VERSANDT', 'ZUGESTELLT', 'STORNIERT']);
    expect(renderToStaticMarkup(createElement(StatusBadge, { status: 'shipped' }))).toBe('<span class="badge mono badge--shipped">VERSANDT</span>');
  });

  it('names every kind of document the import takes', async () => {
    const { docType } = await browser('de');
    expect(DOC_TYPES.map(docType)).toEqual(['RECHNUNG', 'LIEFERSCHEIN', 'KONTOAUSZUG']);
    const en = await browser('en');
    expect(DOC_TYPES.map(en.docType)).toEqual(['INVOICE', 'DELIVERY NOTE', 'STATEMENT']);
    // One the screens do not know yet is shown rather than dropped.
    expect(en.docType('credit_note')).toBe('CREDIT NOTE');
  });

  it('writes a day as the reader does', async () => {
    expect((await browser('de')).formatDate('2026-07-09T12:00:00Z')).toBe('09.07.2026');
    expect((await browser('en')).formatDate('2026-07-09T12:00:00Z')).toBe('09 Jul 2026');
  });

  it('says a refusal of the server in the reader’s language', async () => {
    const { api } = await browser('de', { status: 401, body: { error: 'Invalid email or password' } });
    await expect(api.login('a@example.com', 'x')).rejects.toMatchObject({ status: 401, message: 'E-Mail-Adresse oder Passwort stimmt nicht' });
  });
});
