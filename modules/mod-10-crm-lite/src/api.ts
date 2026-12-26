import type { AccessLevel } from './access';
import type { PageRequest } from './paging';
import type {
  Activity,
  AppConfig,
  Company,
  CompanyRow,
  Contact,
  ContactRow,
  DealDetail,
  DealRow,
  FieldError,
  FollowUp,
  Metrics,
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
    // The editors show one line: it has to say what is wrong, not only that something is.
    if (details.length > 0) message = `${message}: ${details.map((d) => d.message).join(' · ')}`;
    throw new ApiError(res.status, message, details);
  }
  return (await res.json()) as T;
}

function post(values?: Record<string, unknown>): RequestInit & { method: string } {
  return { method: 'POST', body: JSON.stringify(values ?? {}) };
}

function put(values: Record<string, unknown>): RequestInit & { method: string } {
  return { method: 'PUT', body: JSON.stringify(values) };
}

export interface CompanyDetail extends CompanyRow {
  contacts: ContactRow[];
  deals: DealRow[];
}

export interface ContactDetail extends Contact {
  company_name: string | null;
  company: Company | null;
  deals: DealRow[];
  activities: Activity[];
}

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

export interface CompanyOption {
  id: number;
  name: string;
}

export const api = {
  login: (username: string, password: string, otp?: string) =>
    request<{ ok: true; recovery_codes?: string[] }>('/api/login', post({ username, password, ...(otp ? { otp } : {}) })),
  logout: () => request<{ ok: true }>('/api/logout', { method: 'POST' }),
  /** Which credentials this deployment accepts — readable before signing in. */
  authMode: () => request<AuthMode>('/api/auth-mode'),
  me: () => request<{ username: string; access: AccessLevel }>('/api/me'),
  config: () => request<AppConfig>('/api/config'),

  companies: (search: string, page: PageRequest, signal?: AbortSignal) =>
    request<Paged<{ companies: CompanyRow[] }>>(`/api/companies?${pageQuery(page, new URLSearchParams(search ? { search } : {}))}`, { signal }),
  /** Every company's id and name, whole — for the pickers. */
  companyOptions: () => request<{ companies: CompanyOption[] }>('/api/companies/options'),
  company: (id: number) => request<CompanyDetail>(`/api/companies/${id}`),
  createCompany: (values: Record<string, unknown>) => request<Company>('/api/companies', post(values)),
  updateCompany: (id: number, values: Record<string, unknown>) =>
    request<Company>(`/api/companies/${id}`, put(values)),
  deleteCompany: (id: number) => request<{ ok: true }>(`/api/companies/${id}`, { method: 'DELETE' }),

  contacts: (params: URLSearchParams, page: PageRequest, signal?: AbortSignal) =>
    request<Paged<{ contacts: ContactRow[] }>>(`/api/contacts?${pageQuery(page, new URLSearchParams(params))}`, { signal }),
  contact: (id: number) => request<ContactDetail>(`/api/contacts/${id}`),
  createContact: (values: Record<string, unknown>) => request<Contact>('/api/contacts', post(values)),
  updateContact: (id: number, values: Record<string, unknown>) =>
    request<Contact>(`/api/contacts/${id}`, put(values)),
  deleteContact: (id: number) => request<{ ok: true }>(`/api/contacts/${id}`, { method: 'DELETE' }),

  deals: (params: URLSearchParams, page: PageRequest, signal?: AbortSignal) =>
    request<Paged<{ deals: DealRow[] }>>(`/api/deals?${pageQuery(page, new URLSearchParams(params))}`, { signal }),
  deal: (id: number) => request<DealDetail>(`/api/deals/${id}`),
  createDeal: (values: Record<string, unknown>) => request<DealDetail>('/api/deals', post(values)),
  updateDeal: (id: number, values: Record<string, unknown>) => request<DealDetail>(`/api/deals/${id}`, put(values)),
  deleteDeal: (id: number) => request<{ ok: true }>(`/api/deals/${id}`, { method: 'DELETE' }),
  moveStage: (id: number, stage: string, note?: string) =>
    request<DealDetail>(`/api/deals/${id}/stage`, post({ stage, note })),
  reopenDeal: (id: number, stage: string, note?: string) =>
    request<DealDetail>(`/api/deals/${id}/reopen`, post({ stage, note })),
  /** Hand the deal to a colleague (their sign-in email), or to nobody. */
  assignDeal: (id: number, owner: string | null) => request<DealDetail>(`/api/deals/${id}/owner`, post({ owner })),

  activities: (page: PageRequest, signal?: AbortSignal) =>
    request<Paged<{ activities: Activity[] }>>(`/api/activities?${pageQuery(page)}`, { signal }),
  createActivity: (values: Record<string, unknown>) => request<Activity>('/api/activities', post(values)),
  followups: (page: PageRequest, signal?: AbortSignal) =>
    request<Paged<{ followups: FollowUp[]; overdue: number }>>(`/api/followups?${pageQuery(page)}`, { signal }),
  setDone: (id: number, done: boolean) => request<Activity>(`/api/activities/${id}/done`, post({ done })),

  metrics: (from?: string, to?: string) => {
    const params = new URLSearchParams();
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    const qs = params.toString();
    return request<Metrics>(`/api/metrics${qs ? `?${qs}` : ''}`);
  },
};

/** URL of the deals CSV export (triggers a download). */
export const dealsCsvUrl = '/api/deals.csv';
