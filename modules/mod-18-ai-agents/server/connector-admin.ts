import type express from 'express';
import type { AccessLevel, AccessRule, GatewayConnector, IntegrationClient } from '@0815software/platform-clients';
import { ServiceError } from '@0815software/platform-clients';
import type { AuthConfig } from './auth.js';
import { accessOf, actorOf } from './auth.js';
import { DomainError } from './agents.js';
import type { PlatformHooks } from './platform.js';

/**
 * The connectors screen (docs/AI-AGENTS-PLAN.md § 6): PS-05 holds the
 * connectors and enforces the approved versions; this module decides who
 * may do what with them and names the person on every step.
 *
 * Decision of the business side: **only the admin approves** — whoever holds
 * `manage` here (the local admin standalone). That covers setting a
 * connector up, reading and trying its actions, approving a version,
 * withdrawing it, and company sign-ins. It cannot be delegated to `edit` and
 * cannot be switched off: the rules below are not configuration. Everyone
 * else can **request** a connector (`edit`, the default for writes) and
 * connect their **own** account to an approved one (`view`: whoever may use
 * an agent may sign in for it).
 */
export const CONNECTOR_ACCESS_RULES: readonly AccessRule[] = [
  { method: 'GET', path: '/api/connectors', access: 'view' },
  { method: 'GET', path: '/api/connectors/calls', access: 'manage' },
  { method: 'GET', path: '/api/connectors/:id', access: 'manage' },
  { method: 'PUT', path: '/api/connectors/:id/settings', access: 'manage' },
  { method: 'POST', path: '/api/connectors/:id/discover', access: 'manage' },
  { method: 'POST', path: '/api/connectors/:id/test', access: 'manage' },
  { method: 'POST', path: '/api/connectors/:id/approve', access: 'manage' },
  { method: 'POST', path: '/api/connectors/:id/withdraw', access: 'manage' },
  { method: 'DELETE', path: '/api/connectors/:id/accounts/:person', access: 'manage' },
  { method: 'POST', path: '/api/connectors/:id/connect', access: 'view' },
  { method: 'DELETE', path: '/api/connectors/:id/account', access: 'view' },
];

export type ConnectorApi = Pick<
  IntegrationClient,
  | 'listBrowserSignIns'
  | 'forgetBrowserSignIn'
  | 'forgetAllBrowserSignIns'
  | 'listConnectors'
  | 'getConnector'
  | 'requestConnector'
  | 'configureConnector'
  | 'discoverConnector'
  | 'testConnector'
  | 'approveConnector'
  | 'withdrawConnector'
  | 'connectAccount'
  | 'disconnectAccount'
  | 'listGatewayCalls'
>;

/** What someone without `manage` sees of a connector: what it offers and whether they are connected — no set-up. */
export function publicView(c: GatewayConnector, person: string) {
  return {
    id: c.id,
    name: c.name,
    kind: c.kind,
    template: c.template,
    prefix: c.prefix,
    status: c.status,
    auth_mode: c.settings.auth_mode,
    requested_by: c.requested_by,
    actions: (c.version?.definition.actions ?? []).map((a) => ({ name: `${c.prefix}.${a.name}`, title: a.title, access: a.access })),
    my_account: c.accounts.some((a) => a.person === person),
    may_use_company: c.settings.auth_mode !== 'company' || (c.settings.allowed_people ?? []).includes(person),
  };
}

const idOf = (req: express.Request) => {
  const n = Number(req.params.id);
  if (!Number.isInteger(n) || n <= 0) throw new DomainError(404, 'Connector not found');
  return n;
};
const body = (req: express.Request) => (req.body ?? {}) as Record<string, unknown>;

export interface ConnectorAdminOptions {
  /** PS-05; null — no INTEGRATION_URL — answers every route with why. */
  api: ConnectorApi | null;
  auth: AuthConfig;
  platform: PlatformHooks;
}

export function mountConnectorAdmin(app: express.Express, { api, auth, platform }: ConnectorAdminOptions): void {
  // PS-05's answer, passed on with its own status: 409 changed, 422 with fields.
  const through = async <T>(work: (api: ConnectorApi) => Promise<T>): Promise<T> => {
    if (!api) throw new DomainError(503, 'No connector gateway: set INTEGRATION_URL to PS-05');
    try {
      return await work(api);
    } catch (err) {
      if (err instanceof ServiceError) {
        const details = (err.body as { details?: { field: string; message: string }[] } | undefined)?.details ?? [];
        throw new DomainError(err.status >= 500 ? 502 : err.status, err.message, details);
      }
      throw new DomainError(502, `The connector gateway did not answer: ${(err as Error).message}`);
    }
  };
  const audit = (res: express.Response, action: string, id: number, after?: unknown) =>
    void platform.audit({ actor: actorOf(res, auth), action: `connector.${action}`, resource: `connector:${id}`, after });

  app.get('/api/connectors', async (_req, res) => {
    if (!api) {
      res.json({ available: false, connectors: [] });
      return;
    }
    const person = actorOf(res, auth);
    const level: AccessLevel = accessOf(res);
    const { connectors } = await through((a) => a.listConnectors());
    res.json({ available: true, manage: level === 'manage', connectors: level === 'manage' ? connectors : connectors.filter((c) => c.status !== 'withdrawn').map((c) => publicView(c, person)) });
  });

  app.get('/api/connectors/calls', async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    res.json(await through((a) => a.listGatewayCalls({ connector_id: q.connector_id ? Number(q.connector_id) : undefined, person: q.person, run_id: q.run_id, limit: q.limit ? Number(q.limit) : undefined, offset: q.offset ? Number(q.offset) : undefined })));
  });

  app.get('/api/connectors/:id', async (req, res) => {
    res.json(await through((a) => a.getConnector(idOf(req))));
  });

  // A request names what and why — never credentials (plan § 9).
  app.post('/api/connectors', async (req, res) => {
    const b = body(req);
    const kind = b.kind === 'm365_graph' || b.kind === 'mcp' || b.kind === 'web' || b.kind === 'browser' ? b.kind : null;
    if (!kind) throw new DomainError(422, 'Validation failed', [{ field: 'kind', message: 'must be mcp, m365_graph, web or browser' }]);
    const out = await through((a) =>
      a.requestConnector({ name: String(b.name ?? ''), kind, template: b.template === 'workiq' ? 'workiq' : undefined, reason: typeof b.reason === 'string' ? b.reason : undefined, actor: actorOf(res, auth) }),
    );
    audit(res, 'requested', out.connector.id, { name: out.connector.name, kind });
    res.status(201).json(out);
  });

  app.put('/api/connectors/:id/settings', async (req, res) => {
    const id = idOf(req);
    const b = body(req);
    const out = await through((a) => a.configureConnector(id, { ...(b as object), actor: actorOf(res, auth) }));
    // The secret itself never goes to the audit log — only that it changed.
    audit(res, 'configured', id, { fields: Object.keys(b).filter((k) => k !== 'secret'), secret: b.secret === undefined ? 'kept' : b.secret === null ? 'removed' : 'replaced' });
    res.json(out);
  });

  app.post('/api/connectors/:id/discover', async (req, res) => {
    const id = idOf(req);
    res.json(await through((a) => a.discoverConnector(id, { actor: actorOf(res, auth) })));
  });

  app.post('/api/connectors/:id/test', async (req, res) => {
    const id = idOf(req);
    const b = body(req);
    const args = b.arguments && typeof b.arguments === 'object' && !Array.isArray(b.arguments) ? (b.arguments as Record<string, unknown>) : {};
    res.json(await through((a) => a.testConnector(id, { action: String(b.action ?? ''), arguments: args, actor: actorOf(res, auth) })));
  });

  app.post('/api/connectors/:id/approve', async (req, res) => {
    const id = idOf(req);
    const actions = body(req).actions as { name: string; access?: 'read' | 'write'; description?: string; reviewed_read?: boolean }[];
    const out = await through((a) => a.approveConnector(id, { actions, actor: actorOf(res, auth) }));
    audit(res, 'approved', id, { version: out.connector.version?.version, hash: out.connector.version?.hash, actions: out.connector.version?.definition.actions.map((x) => `${x.name}:${x.access}`) });
    res.json(out);
  });

  app.post('/api/connectors/:id/withdraw', async (req, res) => {
    const id = idOf(req);
    const reason = typeof body(req).reason === 'string' ? (body(req).reason as string) : '';
    const out = await through((a) => a.withdrawConnector(id, { reason, actor: actorOf(res, auth) }));
    audit(res, 'withdrawn', id, { reason });
    res.json(out);
  });

  // Only ever one's own account: the person is the session's, not a field.
  app.post('/api/connectors/:id/connect', async (req, res) => {
    const id = idOf(req);
    res.json(await through((a) => a.connectAccount(id, { person: actorOf(res, auth), return_to: String(body(req).return_to ?? '') })));
  });

  app.delete('/api/connectors/:id/account', async (req, res) => {
    const id = idOf(req);
    const person = actorOf(res, auth);
    await through((a) => a.disconnectAccount(id, person, person));
    audit(res, 'account_removed', id, { person });
    res.status(204).end();
  });

  app.delete('/api/connectors/:id/accounts/:person', async (req, res) => {
    const id = idOf(req);
    const person = String(req.params.person);
    await through((a) => a.disconnectAccount(id, person, actorOf(res, auth)));
    audit(res, 'account_removed', id, { person });
    res.status(204).end();
  });
}
