import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { assignTicket, changePriority, changeStatus, createTicket, listTickets, openTickets, nowIso, ticketDetail } from '../server/tickets.js';
import type { HelpdeskAuthConfig } from '../server/tokens.js';
import { PRIORITIES, STATUSES, type TicketRow } from '../shared/types.js';

/**
 * GET /api/tickets is paged (`?limit=&offset=`). Status, priority and
 * assignee are folded from the timeline, so the filters derive them in SQL
 * (the last event of each kind) before LIMIT. Pinned here: page sizes, the
 * total under each filter, the stable order, and that the SQL fold agrees
 * with `deriveState` for every ticket — including one walked back and forth.
 */

const auth: HelpdeskAuthConfig = {
  username: 'agent',
  password: 'test-password',
  secret: 'test-secret',
  ttlHours: 1,
  secureCookie: false,
  intakeSecret: 'test-intake-secret',
};
const NOW = Date.parse('2026-10-23T14:00:00Z');

let db: Database.Database;
let app: Express;
let cookie: string;

beforeEach(async () => {
  db = openDb(':memory:');
  seed(db);
  app = createApp({ db, auth, now: () => NOW });
  const res = await request(app).post('/api/login').send({ username: 'agent', password: 'test-password' });
  cookie = res.headers['set-cookie']![0]!.split(';')[0]!;
  // 60 more tickets, walked through statuses, priorities and assignees so
  // every filter value has members and some tickets changed their minds.
  for (let i = 0; i < 60; i++) {
    const at = (m: number) => nowIso(NOW - (120 - i) * 60_000 + m * 1000);
    const ref = createTicket(db, {
      requesterName: `R${i}`,
      requesterEmail: `r${i}@x.example`,
      subject: `Bulk ${i}`,
      body: 'b',
      priority: PRIORITIES[i % 4]!,
      channel: 'web',
      actor: `r${i}@x.example`,
      actorType: 'requester',
      at: at(0),
    });
    if (i % 3 === 0) changeStatus(db, ref, 'open', 'lead', 'agent', at(1));
    if (i % 6 === 0) changeStatus(db, ref, 'pending', 'lead', 'agent', at(2));
    if (i % 12 === 0) changeStatus(db, ref, 'open', 'lead', 'agent', at(3));
    if (i % 5 === 0 && PRIORITIES[i % 4] !== 'urgent') changePriority(db, ref, 'urgent', 'lead', at(4));
    if (i % 2 === 0) assignTicket(db, ref, 1, 'lead', at(5));
    if (i % 8 === 0) assignTicket(db, ref, null, 'lead', at(6));
  }
});

const get = (path: string) => request(app).get(path).set('Cookie', cookie);

describe('what a dashboard asks', () => {
  it('gets the open tickets as the queue shows them, and counts the settled ones', () => {
    for (const { ref } of listTickets(db, {}, NOW).filter((r) => r.status === 'open').slice(0, 9)) changeStatus(db, ref, 'resolved', 'lead', 'agent', nowIso(NOW));
    const days = listTickets(db, {}, NOW).map((r) => r.created_at.slice(0, 10)).sort();
    const middle = days[Math.floor(days.length / 3)]!;
    for (const range of [{}, { from: middle }, { to: middle }, { from: middle, to: middle }]) {
      const all = listTickets(db, {}, NOW).filter((r) => r.created_at.slice(0, 10) >= (range.from ?? '') && r.created_at.slice(0, 10) <= (range.to ?? '9'));
      const open = all.filter((r) => ['new', 'open', 'pending'].includes(r.status));
      expect(openTickets(db, range, NOW)).toEqual({
        open,
        byStatus: Object.fromEntries(STATUSES.map((s) => [s, all.filter((r) => r.status === s).length])),
      });
    }
    expect(openTickets(db, {}, NOW).byStatus.resolved).toBeGreaterThan(0);
  });
});

describe('GET /api/tickets paging', () => {
  it('returns 50 by default with the total, and pages in a stable order', async () => {
    const all = listTickets(db, {}, NOW);
    const first = await get('/api/tickets');
    expect(first.body.tickets).toHaveLength(50);
    expect(first.body).toMatchObject({ total: all.length, limit: 50, offset: 0 });
    const refs: string[] = [];
    for (let offset = 0; offset < all.length; offset += 11) {
      refs.push(...((await get(`/api/tickets?limit=11&offset=${offset}`)).body.tickets as TicketRow[]).map((t) => t.ref));
    }
    expect(refs).toEqual(all.map((t) => t.ref));
  });

  it('filters status, priority and assignee before the page, exactly as the timeline folds them', async () => {
    const rows = listTickets(db, {}, NOW).map((r) => ticketDetail(db, r.ref, NOW));
    const cases: [string, (r: TicketRow) => boolean][] = [
      ...STATUSES.map((s): [string, (r: TicketRow) => boolean] => [`status=${s}`, (r) => r.status === s]),
      ...PRIORITIES.map((p): [string, (r: TicketRow) => boolean] => [`priority=${p}`, (r) => r.priority === p]),
      ['assignee=unassigned', (r) => r.assignee_id === null],
      ['assignee=1', (r) => r.assignee_id === 1],
      ['status=open&priority=urgent', (r) => r.status === 'open' && r.priority === 'urgent'],
    ];
    for (const [q, keep] of cases) {
      const expected = rows.filter(keep);
      const page = await get(`/api/tickets?${q}&limit=3`);
      expect(page.status, q).toBe(200);
      expect(page.body.total, q).toBe(expected.length);
      expect((page.body.tickets as TicketRow[]).map((t) => t.ref), q).toEqual(expected.slice(0, 3).map((t) => t.ref));
    }
    expect(rows.filter((r) => r.status === 'pending').length).toBeGreaterThan(0);
  });

  it('refuses a limit above 200 and non-integers with 422', async () => {
    for (const q of ['limit=201', 'limit=0', 'limit=1e2', 'offset=-1', 'offset=x']) {
      expect((await get(`/api/tickets?${q}`)).status, q).toBe(422);
    }
  });
});
