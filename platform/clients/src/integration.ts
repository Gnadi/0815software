import { BaseClient } from './http.js';
import type {
  BrowserActResult,
  BrowserFile,
  BrowserSignIn,
  ConnectorEvent,
  GatewayAction,
  GatewayCall,
  GatewayCallResult,
  ConnectorKind,
  GatewayConnector,
  IntegrationConnection,
  MailFetchResult,
  MailboxProbeResult,
  ProxyInput,
  SyncJob,
} from './types.js';

const enc = (v: string | number) => encodeURIComponent(String(v));

/** Client for PS-05 Integration Hub (default port 4005). */
export class IntegrationClient extends BaseClient {
  listConnections(): Promise<{ connections: unknown[] }> {
    return this.apiGet('/api/connections');
  }

  /** Issue a REST call through a stored connection; credentials never leave the hub. */
  proxy(connectionId: number, input: ProxyInput): Promise<{ status: number; body: unknown }> {
    return this.apiPost(`/api/connections/${encodeURIComponent(String(connectionId))}/proxy`, input);
  }

  graphql(connectionId: number, query: string, variables?: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    return this.apiPost(`/api/connections/${encodeURIComponent(String(connectionId))}/graphql`, { query, variables });
  }

  /** The mailbox connections (provider `imap`), redacted — what a module picks its mailbox from. */
  listMailboxes(): Promise<{ connections: IntegrationConnection[] }> {
    return this.apiGet('/api/connections?provider=imap');
  }

  /** Log in to a mailbox connection and count what is unread — the "test connection" button. */
  probeMailbox(connectionId: number): Promise<MailboxProbeResult> {
    return this.apiPost(`/api/connections/${encodeURIComponent(String(connectionId))}/mail/probe`, {});
  }

  /** The oldest unread messages, parsed. Nothing is marked read until `ackMail`. */
  fetchMail(connectionId: number, opts: { limit?: number } = {}): Promise<MailFetchResult> {
    return this.apiPost(`/api/connections/${encodeURIComponent(String(connectionId))}/mail/fetch`, opts);
  }

  /** Mark fetched messages read, once they are stored. 409 when the folder changed since the fetch. */
  ackMail(connectionId: number, uidvalidity: number, uids: number[]): Promise<{ acknowledged: number }> {
    return this.apiPost(`/api/connections/${encodeURIComponent(String(connectionId))}/mail/ack`, { uidvalidity, uids });
  }

  /** Enqueue a sync job; the worker pulls on the hub's tick. */
  sync(connectionId: number, kind: string): Promise<{ sync_job: SyncJob }> {
    return this.apiPost(`/api/connections/${encodeURIComponent(String(connectionId))}/sync`, { kind });
  }

  // ── Connector gateway (token granted `connectors`) ─────────────────
  // The caller decides who may request and who may approve, and names the
  // person as `actor` on every write: PS-05 records it.

  listConnectors(): Promise<{ connectors: GatewayConnector[] }> {
    return this.apiGet('/api/gateway/connectors');
  }

  getConnector(id: number): Promise<{ connector: GatewayConnector; events: ConnectorEvent[] }> {
    return this.apiGet(`/api/gateway/connectors/${enc(id)}`);
  }

  requestConnector(input: { name: string; kind: ConnectorKind; template?: 'workiq'; reason?: string; actor: string }): Promise<{ connector: GatewayConnector }> {
    return this.apiPost('/api/gateway/connectors', input);
  }

  /** `secret`: a string replaces it, null removes it, absent keeps it. */
  configureConnector(
    id: number,
    input: { url?: string; auth_mode?: 'person' | 'company' | 'none'; tenant?: string | null; client_id?: string | null; secret?: string | null; allowed_people?: string[];
      daily_limit?: number;
      search_provider?: 'brave' | null;
      search_price_microcents?: number;
      site_rule?: 'public' | 'list';
      allowed_sites?: string[];
      blocked_sites?: string[];
      with_company_data?: boolean;
      login_sites?: string[];
      self_confirm_logins?: boolean;
      actor: string;
    },
  ): Promise<{ connector: GatewayConnector }> {
    return this.apiPut(`/api/gateway/connectors/${enc(id)}/settings`, input);
  }

  discoverConnector(id: number, input: { actor: string; person?: string }): Promise<{ offered: GatewayConnector['discovered'] }> {
    return this.apiPost(`/api/gateway/connectors/${enc(id)}/discover`, input);
  }

  testConnector(id: number, input: { action: string; arguments: Record<string, unknown>; actor: string; person?: string }): Promise<GatewayCallResult> {
    return this.apiPost(`/api/gateway/connectors/${enc(id)}/test`, input);
  }

  approveConnector(id: number, input: { actions: { name: string; access?: 'read' | 'write'; description?: string; reviewed_read?: boolean }[]; actor: string }): Promise<{ connector: GatewayConnector }> {
    return this.apiPost(`/api/gateway/connectors/${enc(id)}/approve`, input);
  }

  withdrawConnector(id: number, input: { reason: string; actor: string }): Promise<{ connector: GatewayConnector }> {
    return this.apiPost(`/api/gateway/connectors/${enc(id)}/withdraw`, input);
  }

  /** Start a person's sign-in: send the browser to `authorize_url`; it comes back to `return_to`. */
  connectAccount(id: number, input: { person: string; return_to: string }): Promise<{ authorize_url: string }> {
    return this.apiPost(`/api/gateway/connectors/${enc(id)}/connect`, input);
  }

  disconnectAccount(id: number, person: string, actor: string): Promise<void> {
    return this.apiDelete(`/api/gateway/connectors/${enc(id)}/accounts/${enc(person)}?actor=${enc(actor)}`);
  }

  /** The approved actions; with `person`, whether that person can use each now. */
  gatewayCatalogue(person?: string): Promise<{ actions: GatewayAction[] }> {
    return this.apiGet(`/api/gateway/catalogue${person ? `?person=${enc(person)}` : ''}`);
  }

  /**
   * `company_data`: the run also reads company data — the web connector then reads only listed websites.
   * `approved_by`: a writing action runs only as an approved proposal, approved by `person` themself.
   * `idempotency_key`: a write with it is carried out once — asked again it answers `{already_done, at}`, and one
   * nobody knows the outcome of (no answer came back) is refused with 504 unless `repeat` says its person checked.
   * `agent`: the caller's name for the run's agent — a browser's remembered sign-ins belong to person + agent + website.
   */
  callAction(input: { connector_id: number; action: string; arguments: Record<string, unknown>; person: string; run_id?: string; company_data?: boolean; approved_by?: string; agent?: string; idempotency_key?: string; repeat?: boolean }): Promise<GatewayCallResult> {
    return this.apiPost('/api/gateway/call', input);
  }

  /** A browser action waits for its person: their answer, long-polled (at most 25 s a call). */
  browserWait(input: { connector_id: number; person: string; run_id: string; wait: number; timeout_ms?: number }): Promise<{ result: BrowserActResult }> {
    return this.apiPost('/api/gateway/browser/wait', input);
  }

  /**
   * A file from the company for the run's browser to upload (base64, ≤ 10 MB):
   * PS-13 checks its kind and holds it; the answer's `file` is what the agent
   * names in `upload`, and the person says yes before it leaves.
   */
  giveBrowserFile(input: { connector_id: number; person: string; run_id: string; name: string; content: string }): Promise<{ file: { file: string; name: string; type: string; size: number } }> {
    return this.apiPost('/api/gateway/browser/files/give', input);
  }

  /** The files the run's browser downloaded, handed on once (take them before closing). */
  takeBrowserFiles(input: { connector_id: number; person: string; run_id: string }): Promise<{ files: BrowserFile[] }> {
    return this.apiPost('/api/gateway/browser/files/take', input);
  }

  /** The run is over: its browser closes. */
  browserClose(input: { connector_id: number; person: string; run_id: string }): Promise<{ ok: true }> {
    return this.apiPost('/api/gateway/browser/close', input);
  }

  /** A person's remembered browser sign-ins — which agent, which website, until when; never the cookies. */
  listBrowserSignIns(person: string): Promise<{ sign_ins: BrowserSignIn[] }> {
    return this.apiGet(`/api/gateway/browser/sign-ins?person=${enc(person)}`);
  }

  /** The person deletes one remembered sign-in. */
  forgetBrowserSignIn(id: number, person: string): Promise<void> {
    return this.apiDelete(`/api/gateway/browser/sign-ins/${enc(id)}?person=${enc(person)}`);
  }

  /** All of a person's remembered sign-ins (when they leave). */
  forgetAllBrowserSignIns(person: string): Promise<{ deleted: number }> {
    return this.apiDelete(`/api/gateway/browser/sign-ins?person=${enc(person)}`);
  }

  listGatewayCalls(filter: { connector_id?: number; person?: string; run_id?: string; limit?: number; offset?: number } = {}): Promise<{ calls: GatewayCall[]; total: number; limit: number; offset: number }> {
    const q = new URLSearchParams(Object.entries(filter).filter(([, v]) => v !== undefined).map(([k, v]): [string, string] => [k, String(v)]));
    return this.apiGet(`/api/gateway/calls${q.size > 0 ? `?${q}` : ''}`);
  }
}
