import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isCalendarDay, requestError, rowsOf } from '../server/request-errors.js';

/** Copied into every module (scripts/new-module.mjs): what a refused request is told. */

class ServiceError extends Error {
  override name = 'ServiceError';
  constructor(readonly status: number, message: string, readonly body: unknown) {
    super(message);
  }
}
const parser = (type: string, status: number) => Object.assign(new Error('x'), { type, status });

/** The parser and router these packages run with, so the names above are theirs and not this test's. */
const app = express();
app.use(express.json({ limit: '1kb' }));
app.post('/:id', (_req, res) => void res.json({ ok: true }));
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const refused = requestError(err);
  res.status(refused?.status ?? 500).json(refused?.body ?? { error: 'Internal server error' });
});

afterEach(() => vi.restoreAllMocks());

describe('requestError', () => {
  it("answers the body parser's refusals as the caller's mistake", () => {
    expect(requestError(parser('entity.parse.failed', 400))).toEqual({ status: 400, body: { error: 'The request body is not valid JSON' } });
    expect(requestError(parser('entity.too.large', 413))).toEqual({ status: 413, body: { error: 'The request is too large' } });
    expect(requestError(parser('charset.unsupported', 415))?.status).toBe(415);
    expect(requestError(new URIError('URI malformed'))?.status).toBe(400);
  });

  it('recognises what express really throws', async () => {
    const send = (path: string, body: string, type = 'application/json') => request(app).post(path).set('Content-Type', type).send(body);
    expect(await send('/1', '{broken')).toMatchObject({ status: 400, body: { error: 'The request body is not valid JSON' } });
    expect(await send('/1', JSON.stringify({ x: 'x'.repeat(2000) }))).toMatchObject({ status: 413, body: { error: 'The request is too large' } });
    expect((await send('/1', '{}', 'application/json; charset=nonsense')).status).toBe(415);
    expect((await send('/%E0%A4%A', '{}')).status).toBe(400);
  });

  it('passes on what a platform service found wrong with the request, never as "not valid JSON"', () => {
    const details = [{ field: 'iban', message: 'is invalid' }];
    expect(requestError(new ServiceError(422, 'The IBAN is invalid', { error: 'The IBAN is invalid', details }))).toEqual({ status: 422, body: { error: 'The IBAN is invalid', details } });
  });

  it("keeps a refused service token out of the person's session: a 502, logged", () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Passed on as 401, the screen would take it for an expired sign-in.
    for (const status of [401, 403, 500, 503]) expect(requestError(new ServiceError(status, 'no', null))?.status).toBe(502);
    expect(log).toHaveBeenCalledTimes(4);
  });

  it('says that other records refer to it, where a delete hits a foreign key', () => {
    const err = Object.assign(new Error('FOREIGN KEY constraint failed'), { name: 'SqliteError', code: 'SQLITE_CONSTRAINT_FOREIGNKEY' });
    expect(requestError(err)).toMatchObject({ status: 409, body: { error: expect.stringContaining('Other records refer to this one') } });
    expect(requestError(Object.assign(err, { code: 'SQLITE_CORRUPT' }))).toBeNull();
  });

  it('leaves a fault of ours a fault', () => {
    for (const err of [new Error('x'), new TypeError('y'), Object.assign(new Error('z'), { status: 404 }), null, 'text']) expect(requestError(err)).toBeNull();
  });
});

describe('rowsOf', () => {
  it('gives an object for every row, whatever was sent', () => {
    expect(rowsOf([null, 1, 'x', [2], { a: 1 }])).toEqual([{}, {}, {}, {}, { a: 1 }]);
    expect(rowsOf('x')).toEqual([]);
  });
});

describe('isCalendarDay', () => {
  it('knows the days there are', () => {
    for (const day of ['2026-02-28', '2028-02-29', '2026-12-31']) expect(isCalendarDay(day), day).toBe(true);
    for (const day of ['2026-02-30', '2026-02-29', '2026-04-31', '2026-13-01', '2026-2-1', '2026-02-28T00:00:00Z', '', null, 20260228]) expect(isCalendarDay(day), String(day)).toBe(false);
  });
});
