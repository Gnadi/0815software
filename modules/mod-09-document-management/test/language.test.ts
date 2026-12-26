import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { LANGUAGES } from '../shared/locales/index.js';
import { day, houseLanguage, inReadersLanguage, languageFromEnv, said, speakAtHome, t, tn } from '../server/language.js';

/** Copy-in: the server's side of the languages (server/language.ts, docs/LANGUAGES.md). */
afterEach(() => speakAtHome('en'));

describe('the language of the company', () => {
  it('is English unless DEFAULT_LANGUAGE names one, and a wrong name stops the start', () => {
    expect(languageFromEnv({})).toBe('en');
    expect(languageFromEnv({ DEFAULT_LANGUAGE: ' ' })).toBe('en');
    expect(languageFromEnv({ DEFAULT_LANGUAGE: 'de' })).toBe('de');
    for (const wrong of ['deutsch', 'DE', 'constructor']) expect(() => languageFromEnv({ DEFAULT_LANGUAGE: wrong })).toThrow(/DEFAULT_LANGUAGE must be one of en, de/);
  });

  it('is what texts leaving the house are written in', async () => {
    expect([t('ACCOUNT'), said('Internal server error'), tn(2, '{n} thing', '{n} things'), day('2026-08-30T10:00:00Z')]).toEqual(['ACCOUNT', 'Internal server error', '2 things', '2026-08-30']);
    await speakAtHome('de');
    expect(houseLanguage()).toBe('de');
    expect([t('ACCOUNT'), said('Internal server error'), day('2026-08-30T10:00:00Z')]).toEqual(['KONTO', 'Interner Fehler des Servers', '30.08.2026']);
  });
});

describe('what a shell shows of this module', () => {
  const app = express();
  app.use(['/api/summary', '/api/inbox'], inReadersLanguage);
  const body = { module: 'Internal server error', tiles: [{ key: 'Internal server error', label: 'Internal server error', value: 'Internal server error', href: '/x' }], count: 1, items: [{ title: 'Internal server error', detail: 'Acme Ltd', at: null }] };
  app.get('/api/summary', (req, res) => void res.status(req.query.fail ? 401 : 200).json(req.query.fail ? { error: 'Internal server error' } : body));

  it('comes in the language it asks for, and only what is shown', async () => {
    const de = (await request(app).get('/api/summary?lang=de')).body;
    expect(de).toEqual({ ...body, tiles: [{ key: 'Internal server error', label: 'Interner Fehler des Servers', value: 'Internal server error', href: '/x' }], items: [{ title: 'Interner Fehler des Servers', detail: 'Acme Ltd', at: null }] });
  });

  it('is English for a shell that asks for none, for an unknown one, and for an error', async () => {
    for (const q of ['', '?lang=en', '?lang=xx', '?lang=de&lang=de', '?lang=constructor']) expect((await request(app).get(`/api/summary${q}`)).body).toEqual(body);
    expect((await request(app).get('/api/summary?lang=de&fail=1')).body).toEqual({ error: 'Internal server error' });
  });

  it.each(Object.keys(LANGUAGES))('answers in "%s"', async (code) => {
    expect((await request(app).get(`/api/summary?lang=${code}`)).status).toBe(200);
  });
});
