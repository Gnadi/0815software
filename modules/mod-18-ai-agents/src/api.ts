import type {
  Agent,
  AgentDefinition,
  Execution,
  ExecutionView,
  FieldError,
  Me,
  ProposalDetail,
  ProposalStatus,
  ModelChoice,
  TierChoice,
  Report,
  ReportVisibility,
  RunDetail,
  RunSummary,
  RunFile,
  Schedule,
} from '../shared/types';
import type { EventSource } from '../shared/events';
import { t } from './i18n';

export class ApiError extends Error {
  status: number;
  details: FieldError[];

  constructor(status: number, message: string, details: FieldError[] = []) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
    ...init,
  });
  if (!res.ok) {
    let message = t('Request failed ({status})', { status: res.status });
    let details: FieldError[] = [];
    try {
      const body = (await res.json()) as { error?: string; details?: FieldError[] };
      if (body.error) message = body.error;
      if (body.details) details = body.details;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, message, details);
  }
  // 204: nothing to read (removing an account).
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function send(method: string, values?: Record<string, unknown>): RequestInit {
  return { method, body: values ? JSON.stringify(values) : undefined };
}

/**
 * What the server says about signing in: with single sign-on the credentials
 * belong to PS-01 Identity, without it to this module's own admin account.
 */
/** `defaultCredentials`: the shipped admin login still works here — a development install. */
export type AuthMode = ({ sso: false } | { sso: true; org: string }) & { defaultCredentials: boolean };

export const api = {
  login: (username: string, password: string, otp?: string) =>
    request<{ ok: true; recovery_codes?: string[] }>('/api/login', send('POST', { username, password, ...(otp ? { otp } : {}) })),
  logout: () => request<{ ok: true }>('/api/logout', send('POST')),
  /** Which credentials this deployment accepts — readable before signing in. */
  authMode: () => request<AuthMode>('/api/auth-mode'),
  /** Who is signed in, and what they may do (`view` / `edit` / `manage`). */
  me: () => request<Me>('/api/me'),

  interview: (messages: { role: 'user' | 'assistant'; content: string }[]) =>
    request<{
      reply: string;
      done: boolean;
      draft: { title: string; goal: string; instructions: string; tools: string[]; default_schedule: Schedule; run_budget_cents: number | null };
      notes: string[];
      next_runs: string[];
      model: { id: number; label: string };
      first_agent: boolean;
    }>('/api/interview', send('POST', { messages })),
  actions: () =>
    request<{ available: boolean; actions: { name: string; module: string; module_label: string; title: string; description: string; access?: 'read' | 'write' }[]; problems: string[] }>('/api/actions'),
  // What can start an agent here (server/events.ts); available only with PS-02.
  events: () => request<{ available: boolean; sources: EventSource[] }>('/api/events'),
  models: () => request<{ models: ModelChoice[]; tiers: TierChoice[]; demo: boolean }>('/api/models'),
  agents: (scope: 'mine' | 'catalogue' | 'all') => request<{ agents: Agent[] }>(`/api/agents?scope=${scope}`),
  agent: (id: number) => request<{ agent: Agent; history: { type: string; detail: unknown; actor: string; at: string }[] }>(`/api/agents/${id}`),
  createAgent: (def: AgentDefinition) => request<{ agent: Agent; execution: Execution }>('/api/agents', send('POST', { ...def })),
  updateAgent: (id: number, def: AgentDefinition) => request<{ agent: Agent }>(`/api/agents/${id}`, send('PUT', { ...def })),
  publish: (id: number, published: boolean) => request<{ agent: Agent }>(`/api/agents/${id}/${published ? 'publish' : 'unpublish'}`, send('POST')),
  withdraw: (id: number, reason: string) => request<{ agent: Agent }>(`/api/agents/${id}/withdraw`, send('POST', { reason })),
  use: (id: number) => request<{ execution: Execution }>(`/api/agents/${id}/use`, send('POST')),

  executions: () => request<{ executions: ExecutionView[] }>('/api/executions'),
  updateExecution: (id: number, change: { schedule?: Schedule; paused?: boolean; adopt_version?: boolean }) =>
    request<{ execution: ExecutionView }>(`/api/executions/${id}`, send('PATCH', change)),
  executionFiles: (id: number) => request<{ files: RunFile[] }>(`/api/executions/${id}/files`),
  addExecutionFile: (id: number, name: string, content: string) => request<{ files: RunFile[] }>(`/api/executions/${id}/files`, send('POST', { name, content })),
  removeExecutionFile: (id: number, file: number) => request<{ files: RunFile[] }>(`/api/executions/${id}/files/${file}`, send('DELETE')),
  runNow: (id: number, trial = false) => request<{ run: RunSummary }>(`/api/executions/${id}/run`, send('POST', { trial })),

  runs: (offset = 0) => request<{ runs: RunSummary[]; total: number; limit: number; offset: number }>(`/api/runs?limit=50&offset=${offset}`),
  run: (id: number) => request<{ run: RunDetail }>(`/api/runs/${id}`),
  cancelRun: (id: number) => request<{ run: RunSummary }>(`/api/runs/${id}/cancel`, send('POST')),
  resumeRun: (id: number) => request<{ run: RunSummary }>(`/api/runs/${id}/resume`, send('POST')),

  // My agents' browsers (server/screens.ts → PS-13): only ever my own.
  screens: () => request<{ available: boolean; screens: ScreenSummary[] }>('/api/screens'),
  screen: (id: number) => request<{ screen: Screen }>(`/api/screens/${id}`),
  screenFrame: (id: number) => request<{ frame: string | null; type: string }>(`/api/screens/${id}/frame`),
  takeOver: (id: number, confirmSite = false) => request<{ session: Screen }>(`/api/screens/${id}/takeover`, send('POST', { confirm_site: confirmSite })),
  screenInput: (id: number, event: ScreenInput) => request<void>(`/api/screens/${id}/input`, send('POST', { event })),
  giveBack: (id: number, remember = false) => request<{ session: Screen }>(`/api/screens/${id}/give-back`, send('POST', { remember })),
  confirmScreen: (id: number, approve: boolean) => request<{ session: Screen }>(`/api/screens/${id}/confirm`, send('POST', { approve })),
  pauseScreen: (id: number) => request<{ session: Screen }>(`/api/screens/${id}/pause`, send('POST', {})),
  resumeScreen: (id: number) => request<{ session: Screen }>(`/api/screens/${id}/resume`, send('POST', {})),
  stopScreen: (id: number) => request<{ ok: true }>(`/api/screens/${id}/stop`, send('POST', {})),
  // Which 0815 modules agents may use: switched on one by one by the admin (server/agent-modules.ts).
  agentModules: () => request<{ modules: AgentModule[] }>('/api/agent-modules'),
  setAgentModule: (slug: string, enabled: boolean) => request<{ modules: AgentModule[] }>(`/api/agent-modules/${encodeURIComponent(slug)}`, send('PUT', { enabled })),
  // The admin: sign-in websites people confirmed for themselves, and blocking them.
  loginSites: () => request<{ available: boolean; confirmed: { person: string; host: string; confirmed_at: string }[]; blocked: { host: string; blocked_by: string; blocked_at: string }[] }>('/api/login-sites'),
  blockLoginSite: (host: string) => request<unknown>('/api/login-sites/block', send('POST', { host })),
  unblockLoginSite: (host: string) => request<unknown>('/api/login-sites/unblock', send('POST', { host })),
  // Sign-ins I asked to remember (PS-05, server/screens.ts): which agent, which website, until when.
  signIns: () => request<{ available: boolean; sign_ins: SignIn[] }>('/api/sign-ins'),
  forgetSignIn: (id: number) => request<void>(`/api/sign-ins/${id}`, send('DELETE')),

  // What agents proposed to change (server/proposals.ts): only ever my own.
  proposals: (status?: ProposalStatus) => request<{ proposals: ProposalDetail[]; total: number }>(`/api/proposals?limit=100${status ? `&status=${status}` : ''}`),
  proposal: (id: number) => request<{ proposal: ProposalDetail }>(`/api/proposals/${id}`),
  approveProposal: (id: number, args: Record<string, unknown>, repeat = false) => request<{ proposal: ProposalDetail }>(`/api/proposals/${id}/approve`, send('POST', { arguments: args, ...(repeat ? { repeat } : {}) })),
  confirmProposal: (id: number) => request<{ proposal: ProposalDetail }>(`/api/proposals/${id}/confirm`, send('POST', {})),
  rejectProposal: (id: number, reason: string) => request<{ proposal: ProposalDetail }>(`/api/proposals/${id}/reject`, send('POST', { reason })),

  reports: (q: string, offset = 0) =>
    request<{ reports: Omit<Report, 'content'>[]; total: number; limit: number; offset: number }>(`/api/reports?limit=50&offset=${offset}&q=${encodeURIComponent(q)}`),
  report: (id: number) =>
    request<{ report: Report; previous: { id: number; created_at: string; changes: { added: string[]; removed: string[] } } | null }>(`/api/reports/${id}`),
  share: (id: number, visibility: ReportVisibility, shared_with: string[] = []) =>
    request<{ report: Report }>(`/api/reports/${id}/share`, send('POST', { visibility, shared_with })),
  keep: (id: number, kept: boolean) => request<{ report: Report }>(`/api/reports/${id}/keep`, send('POST', { kept })),
  deleteReport: (id: number) => request<{ ok: true }>(`/api/reports/${id}`, send('DELETE')),

  // The stack's one MCP address (server/stack.ts).
  stack: () => request<StackScreen>('/api/stack'),
  stackSettings: (change: { modules?: string[] | null; apps?: { client_id: string; name: string }[] }) =>
    request<unknown>('/api/stack/settings', send('PUT', change)),
  connections: (all = false) => request<{ connections: Connection[] }>(`/api/stack/connections${all ? '/all' : ''}`),
  disconnect: (id: string) => request<{ ok: true }>(`/api/stack/connections/${encodeURIComponent(id)}/disconnect`, send('POST')),

  // Connectors outside the stack (server/connector-admin.ts → PS-05).
  connectors: () => request<{ available: boolean; manage?: boolean; connectors: (ConnectorFull | ConnectorPublic)[] }>('/api/connectors'),
  connector: (id: number) => request<{ connector: ConnectorFull; events: { type: string; actor: string; meta: Record<string, unknown>; at: string }[] }>(`/api/connectors/${id}`),
  requestConnector: (input: { name: string; kind: 'mcp' | 'm365_graph' | 'web' | 'browser'; template?: 'workiq'; reason: string }) =>
    request<{ connector: ConnectorFull }>('/api/connectors', send('POST', input)),
  configureConnector: (id: number, input: Record<string, unknown>) => request<{ connector: ConnectorFull }>(`/api/connectors/${id}/settings`, send('PUT', input)),
  discoverConnector: (id: number) => request<{ offered: ConnectorAction[] }>(`/api/connectors/${id}/discover`, send('POST', {})),
  testConnector: (id: number, action: string, args: Record<string, unknown>) =>
    request<{ text: string; bytes: number }>(`/api/connectors/${id}/test`, send('POST', { action, arguments: args })),
  approveConnector: (id: number, actions: { name: string; access: 'read' | 'write'; description: string; reviewed_read?: boolean }[]) =>
    request<{ connector: ConnectorFull }>(`/api/connectors/${id}/approve`, send('POST', { actions })),
  withdrawConnector: (id: number, reason: string) => request<{ connector: ConnectorFull }>(`/api/connectors/${id}/withdraw`, send('POST', { reason })),
  connectAccount: (id: number) =>
    request<{ authorize_url: string }>(`/api/connectors/${id}/connect`, send('POST', { return_to: `${window.location.origin}${window.location.pathname}` })),
  disconnectAccount: (id: number) => request<void>(`/api/connectors/${id}/account`, send('DELETE')),
  removeAccount: (id: number, person: string) => request<void>(`/api/connectors/${id}/accounts/${encodeURIComponent(person)}`, send('DELETE')),
};

export type ConnectorStatus = 'requested' | 'draft' | 'active' | 'changed' | 'withdrawn';

export interface ConnectorAction {
  name: string;
  title: string;
  description: string;
  input_schema: Record<string, unknown>;
  access: 'read' | 'write';
  personal_data: boolean;
  remote_tool: string | null;
  hash: string;
  missing?: boolean;
  reviewed_read?: boolean;
}

/** What `manage` sees: the whole set-up, no secret. */
export interface ConnectorFull {
  id: number;
  name: string;
  kind: 'mcp' | 'm365_graph' | 'web' | 'browser';
  template: 'workiq' | null;
  prefix: string;
  status: ConnectorStatus;
  reason: string;
  requested_by: string;
  settings: {
    url?: string;
    auth_mode: 'person' | 'company' | 'none';
    tenant?: string;
    client_id?: string;
    allowed_people?: string[];
    daily_limit: number;
    search_provider?: 'brave';
    search_price_microcents?: number;
    site_rule?: 'public' | 'list';
    allowed_sites?: string[];
    blocked_sites?: string[];
    with_company_data?: boolean;
    login_sites?: string[];
    self_confirm_logins?: boolean;
    preview_sites?: string[];
  };
  has_secret: boolean;
  discovered: ConnectorAction[] | null;
  discovered_at: string | null;
  version: { version: number; hash: string; approved_by: string; approved_at: string; definition: { actions: ConnectorAction[] } } | null;
  accounts: { person: string; connected_at: string }[];
  calls_today: number;
}

/** What everyone else sees. */
export interface ConnectorPublic {
  id: number;
  name: string;
  kind: 'mcp' | 'm365_graph' | 'web' | 'browser';
  template: 'workiq' | null;
  prefix: string;
  status: ConnectorStatus;
  auth_mode: 'person' | 'company' | 'none';
  requested_by: string;
  actions: { name: string; title: string; access: 'read' | 'write' }[];
  my_account: boolean;
  may_use_company: boolean;
}

export interface StackScreen {
  endpoint: string | null;
  available: boolean;
  blockers: string[];
  modules: { slug: string; label: string; offered: boolean }[];
  apps: { client_id: string; name: string; added_by: string; added_at: string }[];
  requests: { client_id: string; client_name: string; last_at: string; attempts: number; last_person: string }[];
}

export interface Connection {
  id: string;
  email: string;
  client_id: string;
  client_name: string;
  created_at: string;
  last_used_at: string | null;
}

export type ScreenState = 'working' | 'needs_person' | 'confirm' | 'taken_over' | 'paused' | 'closed';

export interface ScreenSummary {
  id: number;
  ref: string;
  run_id: number | null;
  state: ScreenState;
  created_at: string;
}

export interface Screen extends ScreenSummary {
  person: string;
  url: string | null;
  host: string | null;
  waiting: { reason: 'login' | 'second_factor' | 'captcha' | 'stuck' | 'confirm'; host: string | null; what: string | null; login_allowed: boolean | null; sending?: { to: string | null; method: string; fields: { name: string; value: string }[] } | null } | null;
  signed_in?: boolean;
  sign_in_pages?: { host: string; allowed: boolean }[];
  closes_at: string;
  events: { type: string; detail: Record<string, unknown> | null; actor: string; at: string }[];
}

export interface SignIn {
  id: number;
  agent: string;
  agent_title: string | null;
  host: string;
  created_at: string;
  expires_at: string;
}

export type ScreenInput = { type: 'click'; x: number; y: number } | { type: 'scroll'; x: number; y: number; dy: number } | { type: 'key'; key: string } | { type: 'text'; text: string };

export interface AgentModule {
  slug: string;
  label: string;
  enabled: boolean;
  enabled_by: string | null;
  enabled_at: string | null;
}
