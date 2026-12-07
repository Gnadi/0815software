import type {
  Agent,
  AgentDefinition,
  Execution,
  ExecutionView,
  FieldError,
  Me,
  ModelChoice,
  Report,
  ReportVisibility,
  RunDetail,
  RunSummary,
  Schedule,
} from '../shared/types';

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
    let message = `Request failed (${res.status})`;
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
  return (await res.json()) as T;
}

function send(method: string, values?: Record<string, unknown>): RequestInit {
  return { method, body: values ? JSON.stringify(values) : undefined };
}

/**
 * What the server says about signing in: with single sign-on the credentials
 * belong to PS-01 Identity, without it to this module's own admin account.
 */
export type AuthMode = { sso: false } | { sso: true; org: string };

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
    request<{ available: boolean; actions: { name: string; module: string; module_label: string; title: string; description: string }[]; problems: string[] }>('/api/actions'),
  models: () => request<{ models: ModelChoice[]; demo: boolean }>('/api/models'),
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
  runNow: (id: number, trial = false) => request<{ run: RunSummary }>(`/api/executions/${id}/run`, send('POST', { trial })),

  runs: (offset = 0) => request<{ runs: RunSummary[]; total: number; limit: number; offset: number }>(`/api/runs?limit=50&offset=${offset}`),
  run: (id: number) => request<{ run: RunDetail }>(`/api/runs/${id}`),
  cancelRun: (id: number) => request<{ run: RunSummary }>(`/api/runs/${id}/cancel`, send('POST')),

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
};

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
