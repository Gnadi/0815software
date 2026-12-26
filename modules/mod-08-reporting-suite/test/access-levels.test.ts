import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { Express } from 'express';
import request from 'supertest';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { openDb } from '../server/db.js';
import { buildApp } from './fixture.js';

/**
 * Every route of this module and the level it asks for, written out in
 * test/access-levels.txt and asked of the real app.
 *
 * `access.test.ts` proves that the rules in server/access.ts work. It cannot
 * see one that is missing: a rule lost in a merge, or a new route that never
 * got one, silently falls back to `edit` — and everyone who may edit sends
 * payment runs to the bank. Here that is a line that differs.
 *
 * Changing the list is the decision who may do it. `own` is a route in front
 * of the session gate, which checks its caller itself: sign-in, a machine
 * token, a public link.
 *
 * Byte-identical in every module (copy-in); the list is the module's own.
 */

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-password',
  secret: 'test-secret',
  ttlHours: 1,
  secureCookie: false,
};

interface Layer {
  route?: { path: string | string[]; methods: Record<string, boolean> };
  handle: { stack?: Layer[] };
}

/** Every "METHOD /api/path" the app answers; routers are mounted under /api. */
function routesOf(app: Express): string[] {
  const walk = (stack: Layer[], prefix: string): string[] =>
    stack.flatMap(({ route, handle }) => {
      if (!route) return handle.stack ? walk(handle.stack, '/api') : [];
      return [route.path].flat().flatMap((path) => Object.keys(route.methods).map((m) => `${m.toUpperCase()} ${prefix}${path}`));
    });
  return [...new Set(walk((app as unknown as { router: { stack: Layer[] } }).router.stack, ''))].filter((r) => r.includes(' /api/'));
}

it('every route asks for the level written down for it', async () => {
  const db = openDb(':memory:');
  const app = buildApp({ db, auth, serviceToken: 'test-machine-token', shellOrigins: ['https://workspace.example'] });
  const sessions = openSessions(db, auth);
  const send = (route: string, cookie = '') => {
    const [method, path] = route.split(' ') as [string, string];
    return request(app)[method.toLowerCase() as 'get'](path.replace(/:[^/]+/g, '1')).set('Cookie', cookie);
  };

  const found: string[] = [];
  for (const route of routesOf(app)) {
    // A session of its own each time: one of the routes ends them all.
    const asViewer = await send(route, `${COOKIE_NAME}=${sessions.create('ada@example', 'view')}`);
    let level = 'view';
    if (asViewer.status === 401 || (await send(route)).status !== 401) level = 'own';
    else if (asViewer.status === 403 && asViewer.body.error === 'Insufficient access') level = asViewer.body.required as string;
    found.push(`${level.padEnd(6)} ${route}`);
  }

  const written = readFileSync(new URL('./access-levels.txt', import.meta.url), 'utf8').trim().split('\n');
  expect(found.sort()).toEqual(written);
}, 60_000);
