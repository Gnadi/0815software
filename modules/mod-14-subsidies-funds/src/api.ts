import type { AccessLevel } from './access';
import type { PageRequest } from './paging';
import type {
  ApplicationDetail,
  ApplicationRow,
  AppConfig,
  Dashboard,
  FieldError,
  ProgramDetail,
  ProgramRow,
} from '../shared/types';
import { said, t } from './i18n';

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
      if (body.error) message = said(body.error);
      if (body.details) details = body.details.map((d) => ({ ...d, message: said(d.message) }));
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, message, details);
  }
  return (await res.json()) as T;
}

function post(values?: Record<string, unknown>): RequestInit {
  return { method: 'POST', body: JSON.stringify(values ?? {}) };
}

function put(values: Record<string, unknown>): RequestInit {
  return { method: 'PUT', body: JSON.stringify(values) };
}

export const EXPORT_URL = '/api/export/applications.csv';

/**
 * What the server says about signing in: with single sign-on the credentials
 * belong to PS-01 Identity, without it to this module's own admin account.
 */
/** `defaultCredentials`: the shipped admin login still works here — a development install. */
export type AuthMode = ({ sso: false } | { sso: true; org: string }) & { defaultCredentials: boolean };

/** A list endpoint's page: its rows under their usual key, plus where the page sits. */
export type Paged<T> = T & { total: number; limit: number; offset: number };

export function pageQuery(page: PageRequest, params = new URLSearchParams()): URLSearchParams {
  params.set('limit', String(page.limit));
  params.set('offset', String(page.offset));
  return params;
}

export interface ProgramOption {
  id: number;
  name: string;
  funding_rate: number;
  max_grant_cents: number;
}

export const api = {
  login: (username: string, password: string, otp?: string) =>
    request<{ ok: true; recovery_codes?: string[]; admin: string }>('/api/login', post({ username, password, ...(otp ? { otp } : {}) })),
  logout: () => request<{ ok: true }>('/api/logout', { method: 'POST' }),
  /** Which credentials this deployment accepts — readable before signing in. */
  authMode: () => request<AuthMode>('/api/auth-mode'),
  /** Who is signed in, and what they may do here (`view` / `edit` / `manage`). */
  me: () => request<{ admin: string; access: AccessLevel }>('/api/me'),
  config: () => request<AppConfig>('/api/config'),
  dashboard: () => request<Dashboard>('/api/dashboard'),

  // ── Programs ─────────────────────────────────────────────────────────
  programs: (params: URLSearchParams, page: PageRequest, signal?: AbortSignal) =>
    request<Paged<{ programs: ProgramRow[] }>>(`/api/programs?${pageQuery(page, new URLSearchParams(params))}`, { signal }),
  /** Every open programme, whole — the application form's picker and filter. */
  programOptions: () => request<{ programs: ProgramOption[] }>('/api/programs/options'),
  program: (id: number) => request<ProgramDetail>(`/api/programs/${id}`),
  createProgram: (values: Record<string, unknown>) => request<ProgramDetail>('/api/programs', post(values)),
  updateProgram: (id: number, values: Record<string, unknown>) => request<ProgramDetail>(`/api/programs/${id}`, put(values)),
  deleteProgram: (id: number) => request<{ ok: true }>(`/api/programs/${id}`, { method: 'DELETE' }),

  // ── Applications ─────────────────────────────────────────────────────
  applications: (params: URLSearchParams, page: PageRequest, signal?: AbortSignal) =>
    request<Paged<{ applications: ApplicationRow[] }>>(`/api/applications?${pageQuery(page, new URLSearchParams(params))}`, { signal }),
  application: (id: number) => request<ApplicationDetail>(`/api/applications/${id}`),
  createApplication: (values: Record<string, unknown>) => request<ApplicationDetail>('/api/applications', post(values)),
  updateApplication: (id: number, values: Record<string, unknown>) =>
    request<ApplicationDetail>(`/api/applications/${id}`, put(values)),
  transition: (id: number, values: Record<string, unknown>) =>
    request<ApplicationDetail>(`/api/applications/${id}/transition`, post(values)),
  addTranche: (id: number, values: Record<string, unknown>) =>
    request<ApplicationDetail>(`/api/applications/${id}/tranches`, post(values)),
  addCorrection: (id: number, values: Record<string, unknown>) =>
    request<ApplicationDetail>(`/api/applications/${id}/corrections`, post(values)),
  addObligation: (id: number, values: Record<string, unknown>) =>
    request<ApplicationDetail>(`/api/applications/${id}/obligations`, post(values)),
  toggleObligation: (obligationId: number) =>
    request<ApplicationDetail>(`/api/obligations/${obligationId}/toggle`, post()),
};
