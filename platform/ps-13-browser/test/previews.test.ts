import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { SiteRule } from '../shared/types.js';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { serviceCaller } from '../server/callers.js';
import { configFromEnv } from '../server/config.js';
import { effectivePreviews, parseRule, resourceRefusal, visitRefusal } from '../server/sites.js';
import { fakeEngine, type FakePage } from './fake-engine.js';

/**
 * Checking an implementation (docs/AI-AGENTS-BROWSER.md § 4a): a preview
 * inside the network is reachable only when the approval AND this service
 * name its exact origin; the agent takes screenshots as evidence, which go
 * to the report with the files.
 */

const RULE: SiteRule = { rule: 'public', allowed_sites: [], blocked_sites: [], login_sites: [], self_confirm_logins: false, preview_sites: ['http://preview.firma.internal:3000'] };

describe('a preview address', () => {
  it('opens the network for exactly that origin, and only when both sides name it', () => {
    const both = effectivePreviews(RULE, ['http://preview.firma.internal:3000']);
    expect(visitRefusal('http://preview.firma.internal:3000/angebot/7', RULE, false, both)).toBeNull();
    expect(resourceRefusal('http://preview.firma.internal:3000/api/angebote', both)).toBeNull();
    // Another port, scheme or host of the same network: still closed.
    for (const url of ['http://preview.firma.internal:4001/', 'https://preview.firma.internal:3000/', 'http://ps-01-identity:4001/', 'http://10.0.0.1/']) {
      expect(visitRefusal(url, RULE, false, both), url).not.toBeNull();
      expect(resourceRefusal(url, both), url).not.toBeNull();
    }
    // The approval alone, or the service alone, opens nothing.
    expect(effectivePreviews(RULE, [])).toEqual([]);
    expect(effectivePreviews({ ...RULE, preview_sites: [] }, ['http://preview.firma.internal:3000'])).toEqual([]);
    expect(visitRefusal('http://preview.firma.internal:3000/', RULE, false, effectivePreviews(RULE, []))).toMatch(/not a public website/);
  });

  it('is read as an exact origin, or refused', () => {
    expect(parseRule({ rule: 'public', preview_sites: ['http://Preview.Firma.internal:3000/app/'] }).preview_sites).toEqual(['http://preview.firma.internal:3000']);
    expect(() => parseRule({ rule: 'public', preview_sites: ['ftp://x.intern/'] })).toThrow(/not an http/);
    expect(() => parseRule({ rule: 'public', preview_sites: ['http://user:pw@x.intern/'] })).toThrow(/not an http/);
    expect(parseRule({ rule: 'public' })).not.toHaveProperty('preview_sites');
  });

  it('is configured on the service as origins, and a typo refuses the start', () => {
    expect(configFromEnv({ BROWSER_PREVIEW_ORIGINS: 'http://preview.firma.internal:3000, https://staging.firma.at' }).previewOrigins).toEqual(['http://preview.firma.internal:3000', 'https://staging.firma.at']);
    expect(configFromEnv({}).previewOrigins).toEqual([]);
    expect(() => configFromEnv({ BROWSER_PREVIEW_ORIGINS: 'http://preview.firma.internal:3000/app' })).toThrow(/BROWSER_PREVIEW_ORIGINS/);
    expect(() => configFromEnv({ BROWSER_PREVIEW_ORIGINS: 'preview.firma.internal' })).toThrow(/BROWSER_PREVIEW_ORIGINS/);
  });
});

const WEB: Record<string, FakePage> = {
  'http://preview.firma.internal:3000/': { text: 'Angebot 7 · Summe 1.234,00 € [ref=e1]', elements: { e1: { label: 'PDF' } } },
  'http://ps-01-identity:4001/': { text: 'Identity' },
};
const AGENT = { 'x-service-token': 'gateway-token' };
let app: Express;
let fake: ReturnType<typeof fakeEngine>;

function build(previewOrigins: string[]) {
  fake = fakeEngine(WEB);
  app = createApp({
    db: openDb(':memory:'),
    auth: { username: 'a', password: 'p', secret: 's', ttlHours: 1, secureCookie: false, callers: [serviceCaller('ps-05-connectors', 'gateway-token', ['sessions'])] },
    engine: fake.engine,
    previewOrigins,
  });
}
async function open() {
  return (await request(app).post('/api/sessions').set(AGENT).send({ ref: 'run:1', person: 'eva@firma.at', rule: RULE }).expect(201)).body.session.id as number;
}
const act = (id: number, action: string, args: Record<string, unknown> = {}) => request(app).post(`/api/sessions/${id}/act`).set(AGENT).send({ action, arguments: args });

describe('a check agent’s browser', () => {
  beforeEach(() => build(['http://preview.firma.internal:3000']));

  it('opens the preview, and nothing else inside', async () => {
    const id = await open();
    expect((await act(id, 'open', { url: 'http://preview.firma.internal:3000/' })).body.result.text).toMatch(/Summe 1\.234,00 €/);
    expect((await act(id, 'open', { url: 'http://ps-01-identity:4001/' })).status).toBe(403);
  });

  it('stays closed where the service does not list it', async () => {
    build([]);
    const id = await open();
    expect((await act(id, 'open', { url: 'http://preview.firma.internal:3000/' })).status).toBe(403);
  });

  it('takes screenshots as evidence that go to the report, named, counted, without the person’s keys', async () => {
    const id = await open();
    await act(id, 'open', { url: 'http://preview.firma.internal:3000/' });
    const first = (await act(id, 'screenshot', { caption: 'Schritt 1/Summe' })).body.result;
    expect(first.text).toMatch(/Screenshot “Schritt 1_Summe\.jpg” of http:\/\/preview\.firma\.internal:3000\/: it is attached to the report/);
    expect((await act(id, 'screenshot', { caption: 'Schritt 1/Summe' })).body.result.text).toMatch(/“Schritt 1_Summe \(2\)\.jpg”/);
    expect((await act(id, 'screenshot')).body.result.text).toMatch(/“Bildschirmfoto 3\.jpg”/);
    const files = (await request(app).post(`/api/sessions/${id}/files/take`).set(AGENT).expect(200)).body.files as { name: string; type: string }[];
    expect(files.map((f) => [f.name, f.type])).toEqual([
      ['Schritt 1_Summe.jpg', 'image/jpeg'],
      ['Schritt 1_Summe (2).jpg', 'image/jpeg'],
      ['Bildschirmfoto 3.jpg', 'image/jpeg'],
    ]);
    const events = (await request(app).get(`/api/sessions/${id}`).set(AGENT).expect(200)).body.session.events.filter((e: { type: string }) => e.type === 'screenshot');
    expect(events).toHaveLength(3);
    expect(events[0].detail).toMatchObject({ name: 'Schritt 1_Summe.jpg', url: 'http://preview.firma.internal:3000/' });
  });

  it('takes at most 30', async () => {
    const id = await open();
    await act(id, 'open', { url: 'http://preview.firma.internal:3000/' });
    for (let i = 0; i < 30; i += 1) await act(id, 'screenshot').expect(200);
    expect((await act(id, 'screenshot')).status).toBe(422);
  });
});
