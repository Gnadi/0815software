import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type { Express } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { exportApplicationsCsv } from '../server/csv.js';
import { openDb } from '../server/db.js';
import { moduleSummary } from '../server/summary.js';
import type { ApplicationDetail, ApplicationStatus, Dashboard } from '../shared/types.js';

/**
 * What becomes of a grant after it was approved: reduced after the proof of
 * use, revoked, paid back, or a tranche typed wrongly. And the terms an
 * application is judged by: those of the round it was submitted in.
 */
const NOW = Date.parse('2026-07-20T09:00:00Z');
let app: Express;
let db: Database.Database;
let cookie: string;
let program: number;

const send = (method: 'post' | 'put', path: string, body: Record<string, unknown>) => request(app)[method](path).set('Cookie', cookie).send(body);
const PROGRAM = { name: 'Digital', funding_body: 'BMWK', category: 'digitalisation', funding_rate: 50, max_grant_cents: 50_000_00, status: 'open' };

async function draft(values: Record<string, unknown> = {}): Promise<ApplicationDetail> {
  return (await send('post', '/api/applications', { program_id: program, title: 'ERP', eligible_costs_cents: 100_000_00, requested_amount_cents: 40_000_00, ...values }).expect(201)).body;
}
const move = (id: number, to: ApplicationStatus, values: Record<string, unknown> = {}) => send('post', `/api/applications/${id}/transition`, { to, ...values });

async function granted(cents = 10_000_00): Promise<number> {
  const { id } = await draft();
  await move(id, 'submitted').expect(200);
  await move(id, 'under_review').expect(200);
  await move(id, 'approved', { approved_amount_cents: cents }).expect(200);
  return id;
}
const tranche = async (id: number, cents: number): Promise<number> =>
  ((await send('post', `/api/applications/${id}/tranches`, { disbursed_on: '2026-07-01', amount_cents: cents }).expect(200)).body as ApplicationDetail).tranches.at(-1)!.id;
const correct = (id: number, values: Record<string, unknown>) => send('post', `/api/applications/${id}/corrections`, { effective_on: '2026-07-10', reason: 'Proof of use', ...values });

beforeEach(async () => {
  db = openDb(':memory:');
  app = createApp({ db, auth: { username: 'admin', password: 'pw', secret: 's', ttlHours: 1, secureCookie: false }, now: () => NOW });
  cookie = (await request(app).post('/api/login').send({ username: 'admin', password: 'pw' }).expect(200)).headers['set-cookie']![0]!.split(';')[0]!;
  program = (await send('post', '/api/programs', PROGRAM).expect(201)).body.id;
});

describe('a grant cut after the proof of use', () => {
  it('no longer waits for the money that will not come', async () => {
    const id = await granted();
    await tranche(id, 8_000_00);
    const after = (await correct(id, { kind: 'reduction', amount_cents: 2_000_00 }).expect(200)).body;
    expect(after).toMatchObject({ approved_amount_cents: 10_000_00, granted_cents: 8_000_00, remaining_cents: 0, repayable_cents: 0, fully_disbursed: true });
    expect(after.corrections).toMatchObject([{ kind: 'reduction', amount_cents: 2_000_00, reason: 'Proof of use', actor: 'admin', cancelled: false }]);

    const { portfolio } = (await request(app).get('/api/dashboard').set('Cookie', cookie)).body as Dashboard;
    expect(portfolio).toMatchObject({ approved_cents: 8_000_00, disbursed_cents: 8_000_00, remaining_cents: 0 });
    const tile = moduleSummary(db, {}, { now: () => new Date(NOW) }).tiles.find((t) => t.key === 'outstanding')!;
    expect(tile).toMatchObject({ value: '0,00 €', unit: '0 grants' });
    // The export keeps what was approved and says what is left of it.
    const [head, row] = exportApplicationsCsv(db).split('\r\n').map((l) => l.split(','));
    expect(row![head!.indexOf('approved_amount_cents')]).toBe('1000000');
    expect(row![head!.indexOf('granted_cents')]).toBe('800000');
  });

  it('owes back what was received beyond it, until it is repaid', async () => {
    const id = await granted();
    await tranche(id, 10_000_00);
    // Nothing is owed before the grant is reduced.
    expect((await correct(id, { kind: 'repayment', amount_cents: 1 }).expect(422)).body.details[0].message).toContain('Only 0,00 € are owed back');
    expect((await correct(id, { kind: 'reduction', amount_cents: 2_000_00 })).body).toMatchObject({ remaining_cents: 0, repayable_cents: 2_000_00, fully_disbursed: false });
    await correct(id, { kind: 'repayment', amount_cents: 2_000_01 }).expect(422);
    expect((await correct(id, { kind: 'repayment', amount_cents: 2_000_00 })).body).toMatchObject({
      disbursed_cents: 8_000_00, remaining_cents: 0, repayable_cents: 0, fully_disbursed: true,
    });
    // What went back does not come again.
    await send('post', `/api/applications/${id}/tranches`, { disbursed_on: '2026-07-11', amount_cents: 1 }).expect(422);
  });

  it('can be revoked whole, and not beyond', async () => {
    const id = await granted();
    await correct(id, { kind: 'reduction', amount_cents: 10_000_01 }).expect(422);
    expect((await correct(id, { kind: 'reduction', amount_cents: 10_000_00 }).expect(200)).body).toMatchObject({ status: 'approved', granted_cents: 0, remaining_cents: 0 });
  });
});

describe('a wrong entry', () => {
  it('a tranche is cancelled, stays readable and can be entered again', async () => {
    const id = await granted();
    const wrong = await tranche(id, 9_000_00);
    const after = (await correct(id, { kind: 'tranche_cancelled', tranche_id: wrong, reason: 'Typo' }).expect(200)).body;
    expect(after).toMatchObject({ disbursed_cents: 0, remaining_cents: 10_000_00 });
    expect(after.tranches).toMatchObject([{ id: wrong, amount_cents: 9_000_00, cancelled: true }]);
    await correct(id, { kind: 'tranche_cancelled', tranche_id: wrong }).expect(409);
    await tranche(id, 4_000_00);
    // With 4.000 booked in its place the 9.000 cannot come back: more than was granted.
    const correction = after.corrections[0].id;
    await correct(id, { kind: 'cancelled', correction_id: correction }).expect(409);
    // Nor is somebody else's tranche reachable from here.
    const other = await granted();
    await correct(other, { kind: 'tranche_cancelled', tranche_id: wrong }).expect(404);
    await correct(other, { kind: 'cancelled', correction_id: correction }).expect(404);
  });

  it('a reduction is taken back — but not under a repayment that followed from it', async () => {
    const id = await granted();
    const paid = await tranche(id, 10_000_00);
    const reduction = (await correct(id, { kind: 'reduction', amount_cents: 3_000_00 })).body.corrections[0].id;
    const repayment = (await correct(id, { kind: 'repayment', amount_cents: 1_000_00 })).body.corrections[1].id;
    expect((await correct(id, { kind: 'cancelled', correction_id: reduction }).expect(409)).body.error).toContain('take the repayment back first');
    await correct(id, { kind: 'tranche_cancelled', tranche_id: paid }).expect(409);
    // Refused means nothing was written.
    expect(db.prepare('SELECT COUNT(*) AS n FROM award_corrections').get()).toEqual({ n: 2 });
    await correct(id, { kind: 'cancelled', correction_id: repayment, reason: 'Booked twice' }).expect(200);
    const after = (await correct(id, { kind: 'cancelled', correction_id: reduction, reason: 'Objection upheld' }).expect(200)).body;
    expect(after).toMatchObject({ granted_cents: 10_000_00, disbursed_cents: 10_000_00, repayable_cents: 0 });
    expect(after.corrections.map((c: { kind: string; cancelled: boolean }) => [c.kind, c.cancelled])).toEqual([
      ['reduction', true], ['repayment', true], ['cancelled', false], ['cancelled', false],
    ]);
    await correct(id, { kind: 'cancelled', correction_id: reduction }).expect(409);
    // A cancellation is not itself cancelled: record the change again instead.
    await correct(id, { kind: 'cancelled', correction_id: after.corrections[2].id }).expect(404);
  });

  it('needs a reason, a date and an approved grant', async () => {
    const id = await granted();
    const bad = await correct(id, { kind: 'reduction', amount_cents: 0, reason: ' ', effective_on: '2026-02-30' }).expect(422);
    expect(bad.body.details.map((d: { field: string }) => d.field).sort()).toEqual(['amount_cents', 'effective_on', 'reason']);
    await correct(id, { kind: 'refund' }).expect(422);
    await correct((await draft()).id, { kind: 'reduction', amount_cents: 1 }).expect(409);
  });
});

describe('the terms an application is judged by', () => {
  it('never ask for more than the programme grants at all', async () => {
    await send('put', `/api/programs/${program}`, { ...PROGRAM, max_grant_cents: 10_000_00 }).expect(200);
    const over = await send('post', '/api/applications', { program_id: program, title: 'ERP', eligible_costs_cents: 100_000_00, requested_amount_cents: 50_000_00 }).expect(422);
    expect(over.body.details[0].message).toContain('10.000,00 €');
    expect((await draft({ requested_amount_cents: 10_000_00 })).funding_cap_cents).toBe(10_000_00);
  });

  it('are those of the round it was submitted in; a draft follows the programme', async () => {
    const submitted = (await draft()).id;
    await move(submitted, 'submitted').expect(200);
    await move(submitted, 'under_review').expect(200);
    const open = (await draft()).id;
    await send('put', `/api/programs/${program}`, { ...PROGRAM, funding_rate: 30, max_grant_cents: 20_000_00 }).expect(200);

    const get = async (id: number) => (await request(app).get(`/api/applications/${id}`).set('Cookie', cookie)).body as ApplicationDetail;
    expect(await get(submitted)).toMatchObject({ funding_rate: 50, max_grant_cents: 50_000_00, funding_cap_cents: 50_000_00 });
    expect(await get(open)).toMatchObject({ funding_rate: 30, funding_cap_cents: 20_000_00 });
    // The draft asks for more than the new round gives: not submitted as it is.
    expect((await move(open, 'submitted').expect(422)).body.details[0].field).toBe('requested_amount_cents');
    await move(submitted, 'approved', { approved_amount_cents: 40_000_00 }).expect(200);
  });

  it('an older database takes the programme as it stands for what was submitted', () => {
    const work = mkdtempSync(join(tmpdir(), 'funds-'));
    try {
      const path = join(work, 'data.db');
      const old = openDb(path);
      old.exec(`
        ALTER TABLE applications DROP COLUMN submitted_funding_rate;
        ALTER TABLE applications DROP COLUMN submitted_max_grant_cents;
        INSERT INTO programs (id, name, funding_body, category, funding_rate, max_grant_cents, created_at) VALUES (1, 'P', 'B', 'c', 50, 1000, 'x');
        INSERT INTO applications (id, ref, program_id, title, status, eligible_costs_cents, requested_amount_cents, created_at)
          VALUES (1, 'A-1', 1, 'a', 'submitted', 100, 50, 'x'), (2, 'A-2', 1, 'b', 'draft', 100, 50, 'x');
      `);
      old.close();
      const upgraded = openDb(path);
      expect(upgraded.prepare('SELECT submitted_funding_rate, submitted_max_grant_cents FROM applications ORDER BY id').raw().all()).toEqual([[50, 1000], [null, null]]);
      upgraded.close();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
