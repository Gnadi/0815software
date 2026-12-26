import type { AccessLevel } from './access';
import type { ResourceDef } from '../shared/resources';
import { said, t } from './i18n';

export type Row = { id: number } & Record<string, string | number | null>;

export interface ListResponse {
  rows: Row[];
  /** Every row matching the search and filters, not just this page. */
  total: number;
  limit: number;
  offset: number;
}

export interface ConfigResponse {
  resources: ResourceDef[];
  username: string;
  /** What the signed-in person may do here (`view` / `edit` / `manage`). */
  access: AccessLevel;
}

export interface FieldError {
  field: string;
  /** As the server wrote it: who shows it knows the names in it (src/resource-texts.ts). */
  message: string;
}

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
      if (body.details) details = body.details;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, message, details);
  }
  return (await res.json()) as T;
}

/**
 * What the server says about signing in: with single sign-on the credentials
 * belong to PS-01 Identity, without it to this module's own admin account.
 */
/** `defaultCredentials`: the shipped admin login still works here — a development install. */
export type AuthMode = ({ sso: false } | { sso: true; org: string }) & { defaultCredentials: boolean };

export const api = {
  login: (username: string, password: string, otp?: string) =>
    request<{ ok: true; recovery_codes?: string[] }>('/api/login', { method: 'POST', body: JSON.stringify({ username, password, ...(otp ? { otp } : {}) }) }),
  logout: () => request<{ ok: true }>('/api/logout', { method: 'POST' }),
  /** Which credentials this deployment accepts — readable before signing in. */
  authMode: () => request<AuthMode>('/api/auth-mode'),
  config: () => request<ConfigResponse>('/api/config'),
  list: (resource: string, params: URLSearchParams, signal?: AbortSignal) =>
    request<ListResponse>(`/api/${resource}?${params}`, { signal }),
  create: (resource: string, values: Record<string, unknown>) =>
    request<Row>(`/api/${resource}`, { method: 'POST', body: JSON.stringify(values) }),
  update: (resource: string, id: number, values: Record<string, unknown>) =>
    request<Row>(`/api/${resource}/${id}`, { method: 'PUT', body: JSON.stringify(values) }),
  remove: (resource: string, id: number) =>
    request<{ ok: true }>(`/api/${resource}/${id}`, { method: 'DELETE' }),
  bulkDelete: (resource: string, ids: number[]) =>
    request<{ ok: true; deleted: number }>(`/api/${resource}/bulk-delete`, {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }),
};

/** Trigger a browser download of a CSV export. */
export function exportUrl(resource: string, params?: URLSearchParams): string {
  const query = params && params.size > 0 ? `?${params}` : '';
  return `/api/${resource}/export.csv${query}`;
}
