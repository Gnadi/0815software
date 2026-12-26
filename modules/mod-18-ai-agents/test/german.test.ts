import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { EVENT_SOURCES, eventLabel } from '../shared/events.js';
import { translatorFor } from '../shared/locales/index.js';
import { MODULE_LABELS } from '../shared/module-labels.js';
import type { WireMessage } from '@0815software/platform-clients';
import { demoGateway } from '../server/ai.js';
import { createAgent, DomainError } from '../server/agents.js';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { demoInterview } from '../server/demo-interview.js';
import { collectInbox, notifyBrowserWaits } from '../server/inbox-rules.js';
import { speakAtHome } from '../server/language.js';
import type { People } from '../server/people.js';
import { approveProposal, confirmProposal, createProposal } from '../server/proposals.js';
import { addEvent, cancelRun, createRunner, getRun, queueRun } from '../server/runs.js';

/**
 * What a German reader of this module sees (docs/LANGUAGES.md): the texts are
 * English in the code and in the records, and German where a person reads
 * them. A missing pattern would show English in the middle of a German screen,
 * and from the English side nobody would notice.
 */
const german = await translatorFor('de');
const ADA = 'ada@example';

let db: Database.Database;
let execution: number;

beforeEach(() => {
  db = openDb(':memory:');
  execution = createAgent(
    db,
    { title: 'Mahnwesen', goal: 'Offene Posten zusammenfassen.', instructions: '', model_id: 0, tools: [], run_budget_cents: null, default_schedule: { kind: 'manual' } },
    ADA,
  ).execution.id;
});
afterEach(() => speakAtHome('en'));

describe('a run', () => {
  it('keeps its reason in English, and says it in German', () => {
    const run = queueRun(db, execution, 'manual', null, ADA)!;
    cancelRun(db, run.id, ADA);
    const { reason } = getRun(db, run.id, ADA);
    expect(reason).toBe('cancelled by its person');
    expect(german.said(reason!)).toBe('von der Person abgebrochen');
    for (const [stored, shown] of [
      ['Interrupted by a restart — started again as run 7', 'Durch einen Neustart unterbrochen – neu gestartet als Lauf 7'],
      ['Stopped: the run cost more than its budget of 50 cents', 'Beendet: Der Lauf hat mehr gekostet als erlaubt (50 Cent)'],
      ['The model could not answer: timeout', 'Das Modell konnte nicht antworten: timeout'],
    ] as const) {
      expect(german.said(stored)).toBe(shown);
    }
  });

  it('refuses in whole sentences', () => {
    const run = queueRun(db, execution, 'manual', null, ADA)!;
    cancelRun(db, run.id, ADA);
    let refusal = '';
    try {
      cancelRun(db, run.id, ADA);
    } catch (err) {
      refusal = (err as DomainError).message;
    }
    expect(refusal).toBe('The run was already cancelled');
    expect(german.said(refusal)).toBe('Der Lauf wurde bereits abgebrochen');
  });

  it('writes the demo report in the language of the company', async () => {
    await speakAtHome('de');
    const run = queueRun(db, execution, 'manual', null, ADA)!;
    await createRunner({ db, gateway: demoGateway }).drain();
    const { content } = db.prepare('SELECT content FROM reports WHERE run_id = ?').get(run.id) as { content: string };
    expect(content).toMatch(/^## Ergebnis \(Demo-Modell\)/);
    expect(content).toContain('**Auftrag:** Offene Posten zusammenfassen.');
  });
});

describe('a proposal', () => {
  it('says where it stands in one sentence, in either language', async () => {
    const run = queueRun(db, execution, 'manual', null, ADA)!;
    const id = createProposal(db, { runId: run.id, person: ADA, action: 'crm-lite.note', title: 'Notiz', arguments: {} });
    const refused = (() => {
      try {
        confirmProposal(db, id, ADA);
        return '';
      } catch (err) {
        return (err as DomainError).message;
      }
    })();
    expect(refused).toBe('Only a proposal without a known outcome is confirmed — this one is proposed');
    expect(german.said(refused)).toBe('Nur ein Vorschlag mit unbekanntem Ausgang lässt sich bestätigen – dieser ist vorgeschlagen');
    const executor = { execute: async () => ({ output: 'done' }) };
    await approveProposal(db, executor, id, ADA, {});
    const again = await approveProposal(db, executor, id, ADA, {}).catch((err: Error) => err.message);
    expect(again).toBe('The proposal was already executed');
    expect(german.said(again as string)).toBe('Der Vorschlag ist bereits ausgeführt');
  });
});

describe('what waits for a person', () => {
  it('is named in the language the shell asks for', async () => {
    const run = queueRun(db, execution, 'manual', null, ADA)!;
    addEvent(db, run.id, 'failed', 'runner', 'The run is not paused');
    const [item] = collectInbox(db, ADA, 'edit').items;
    expect(item!.title).toBe('Run failed: Mahnwesen');
    expect(german.said(item!.title)).toBe('Lauf fehlgeschlagen: Mahnwesen');
    // Through the route a shell uses, with ?lang=de.
    const app = createApp({ db, auth: { username: 'admin', password: 'p', secret: 's', ttlHours: 1, secureCookie: false }, serviceToken: 'stack', gateway: demoGateway });
    const inbox = await request(app).get(`/api/inbox?for=${ADA}&level=edit&lang=de`).set('X-Service-Token', 'stack').expect(200);
    expect(inbox.body.items[0].title).toBe('Lauf fehlgeschlagen: Mahnwesen');
  });

  it('is pushed with titles the catalogue knows', () => {
    const sent: string[] = [];
    const people = { notify: (n: { title: string }) => void sent.push(n.title) } as unknown as People;
    for (const reason of ['confirm', 'login']) notifyBrowserWaits(people, ADA, { session: 1, wait: 1, reason, text: 'x' });
    expect(sent.map(german.said)).toEqual(['Ihr Agent bittet um ein Ja', 'Der Browser Ihres Agenten braucht Sie']);
  });
});

describe('names of modules and events', () => {
  it('are one table, all of them German for a German reader', () => {
    for (const source of EVENT_SOURCES) {
      expect(source.label).toBe(MODULE_LABELS[source.slug as keyof typeof MODULE_LABELS]);
      for (const event of source.events) expect(german.said(event.label)).not.toBe(event.label);
    }
    expect(eventLabel('support-tickets', 'ticket.created', german.said)).toBe('Support: Ticket eingegangen');
    expect(eventLabel('support-tickets', 'ticket.created')).toBe('Support: Ticket received');
    // A name inside a sentence is translated with it.
    expect(german.said('Inventory is not reachable: timeout')).toBe('Lager ist nicht erreichbar: timeout');
  });
});

describe('the demo interview', () => {
  const ask = (text: string) => {
    const messages = [
      { role: 'system', content: '- inventory-management.stock_low: Inventory — Articles below their reorder point' },
      { role: 'user', content: text },
    ] as WireMessage[];
    return demoInterview(messages);
  };

  it('understands either language', async () => {
    expect(ask('Every morning: what is low in the inventory?')).toMatchObject({ done: true, draft: { schedule_kind: 'cron', tools: ['inventory-management.stock_low'] } });
    expect(ask('What is low? By hand.')).toMatchObject({ done: true, draft: { schedule_kind: 'manual' } });
    expect(ask('Jeden Morgen')).toMatchObject({ done: true, draft: { schedule_kind: 'cron' } });
    await speakAtHome('de');
    expect(ask('Was geht im Lager zur Neige?')).toMatchObject({ done: false, draft: { tools: ['inventory-management.stock_low'] } });
  });

  it('answers in German for a German reader', () => {
    expect(german.said(ask('Was ist offen?').reply)).toBe('(Demo) Wann soll der Agent laufen – täglich, wöchentlich, monatlich oder nur von Hand?');
  });
});

describe('the moment in the form', () => {
  it('is what the field takes, however the reader’s language writes a day', async () => {
    vi.stubGlobal('window', { location: { href: 'http://x.test/?lang=de' }, history: { replaceState() {}, state: null }, localStorage: { getItem: () => null, setItem() {} } });
    vi.stubGlobal('document', { documentElement: { lang: '' } });
    const { startLanguage } = await import('../src/i18n');
    await startLanguage();
    const { fmtDateTime } = await import('../src/when');
    const { momentInput } = await import('../src/moment-input');
    vi.unstubAllGlobals();
    const at = new Date(2026, 11, 8, 9, 30).toISOString();
    expect(fmtDateTime(at)).toBe('08.12.2026 09:30');
    expect(momentInput(at)).toBe('2026-12-08T09:30');
  });
});

describe('what a choice sends', () => {
  it('is a code, never a translated word', () => {
    // `<option value={t('none')}>` would send "ohne" to the server, and only from a German screen.
    const dir = join(import.meta.dirname, '..', 'src', 'components');
    const sent = readdirSync(dir).flatMap((file) => [...readFileSync(join(dir, file), 'utf8').matchAll(/\b(?:value|key|name|type)=\{(?:t|tn|said)\([^}]*\}/g)].map((m) => `${file}: ${m[0]}`));
    expect(sent).toEqual([]);
  });
});
