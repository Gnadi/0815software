import type { AccessLevel } from './access';
import type { PageRequest } from './paging';
import type {
  DepartmentRow,
  EmployeeDetail,
  EmployeeRow,
  FieldError,
  OnboardingFlags,
  OnboardingLists,
  OrgNode,
  OwnProfile,
  PrivateData,
  ProfileChange,
  ProfileRequest,
} from '../shared/types';
import { said, t } from './i18n';
import { fmtDate } from './when';

/** What the server says, in the reader's language, and a day in it as they write days: "their last day is 2026-08-31". */
export const spoken = (text: string): string => said(text).replace(/\b\d{4}-\d{2}-\d{2}\b/g, (day) => fmtDate(day));

const FIELD_NAME: Record<string, string> = {
  name: t('Name'),
  email: t('Email'),
  code: t('Code'),
  job_title: t('Job title'),
  department_id: t('Department'),
  phone: t('Phone'),
  location: t('Location'),
  start_date: t('Start date'),
  last_day: t('Last working day'),
  private_phone: t('Private phone'),
  address: t('Private address'),
  emergency_name: t('Emergency contact'),
  emergency_relation: t('Emergency contact relation'),
  emergency_phone: t('Emergency contact phone'),
};

/** "job_title is required", with the name the field has on the form. */
export function fieldMessage({ field, message }: FieldError): string {
  const text = spoken(message);
  const name = FIELD_NAME[field];
  return name !== undefined && text.startsWith(`${field} `) ? name + text.slice(field.length) : text;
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
      if (body.error) message = spoken(body.error);
      if (body.details) details = body.details.map((d) => ({ ...d, message: fieldMessage(d) }));
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, message, details);
  }
  return (await res.json()) as T;
}

function post(values?: Record<string, unknown>): RequestInit & { method: string } {
  return { method: 'POST', body: JSON.stringify(values ?? {}) };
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

export const api = {
  login: (username: string, password: string, otp?: string) =>
    request<{ ok: true; recovery_codes?: string[] }>('/api/login', post({ username, password, ...(otp ? { otp } : {}) })),
  logout: () => request<{ ok: true }>('/api/logout', { method: 'POST' }),
  /** Which credentials this deployment accepts — readable before signing in. */
  authMode: () => request<AuthMode>('/api/auth-mode'),
  me: () => request<{ username: string; access: AccessLevel; employee_id: number | null }>('/api/me'),

  // Self-service (server/profile.ts): one's own record; HR's side below.
  myProfile: () => request<OwnProfile>('/api/me/profile'),
  updateMyProfile: (values: Record<string, unknown>) => request<OwnProfile>('/api/me/profile', { method: 'PUT', body: JSON.stringify(values) }),
  requestChange: (values: { field: 'name' | 'address'; value: string; reason?: string }) => request<ProfileRequest>('/api/me/profile/requests', post(values)),
  withdrawChange: (id: number) => request<ProfileRequest>(`/api/me/profile/requests/${id}/withdraw`, post()),
  profileRequests: (status: string | undefined, page: PageRequest, signal?: AbortSignal) =>
    request<Paged<{ requests: ProfileRequest[] }>>(`/api/profile-requests?${pageQuery(page, new URLSearchParams(status ? { status } : {}))}`, { signal }),
  approveChange: (id: number) => request<ProfileRequest>(`/api/profile-requests/${id}/approve`, post()),
  rejectChange: (id: number, note: string) => request<ProfileRequest>(`/api/profile-requests/${id}/reject`, post({ note })),
  privateData: (id: number) => request<{ private: PrivateData; changes: ProfileChange[] }>(`/api/employees/${id}/private`),
  updatePrivateData: (id: number, values: Record<string, unknown>) =>
    request<{ private: PrivateData; changes: ProfileChange[] }>(`/api/employees/${id}/private`, { method: 'PUT', body: JSON.stringify(values) }),
  erasePrivateData: (id: number) => request<{ private: PrivateData; changes: ProfileChange[] }>(`/api/employees/${id}/private`, { method: 'DELETE' }),

  departments: () => request<{ departments: DepartmentRow[] }>('/api/departments'),
  createDepartment: (values: Record<string, unknown>) =>
    request<DepartmentRow>('/api/departments', post(values)),
  updateDepartment: (id: number, values: Record<string, unknown>) =>
    request<DepartmentRow>(`/api/departments/${id}`, { method: 'PUT', body: JSON.stringify(values) }),
  deleteDepartment: (id: number) =>
    request<{ ok: true }>(`/api/departments/${id}`, { method: 'DELETE' }),

  employees: (params: URLSearchParams, page: PageRequest, signal?: AbortSignal) =>
    request<Paged<{ employees: EmployeeRow[]; today: string }>>(`/api/employees?${pageQuery(page, new URLSearchParams(params))}`, { signal }),
  /** Every active person, whole — for the manager picker. */
  employeeOptions: () => request<{ employees: { id: number; name: string; job_title: string }[] }>('/api/employees/options'),
  locations: () => request<{ locations: string[] }>('/api/locations'),
  employeeDetail: (id: number) => request<EmployeeDetail>(`/api/employees/${id}`),
  createEmployee: (values: Record<string, unknown>) =>
    request<EmployeeDetail>('/api/employees', post(values)),
  updateEmployee: (id: number, values: Record<string, unknown>) =>
    request<EmployeeDetail>(`/api/employees/${id}`, { method: 'PUT', body: JSON.stringify(values) }),
  offboard: (id: number, lastDay: string) => request<EmployeeDetail>(`/api/employees/${id}/offboard`, post({ last_day: lastDay })),
  correctLastDay: (id: number, lastDay: string) =>
    request<EmployeeDetail>(`/api/employees/${id}/last-day`, { method: 'PUT', body: JSON.stringify({ last_day: lastDay }) }),
  tellTimeTracking: (id: number) => request<EmployeeDetail>(`/api/employees/${id}/last-day/tell`, post()),
  reactivate: (id: number) => request<EmployeeDetail>(`/api/employees/${id}/reactivate`, post()),
  erase: (id: number) => request<EmployeeDetail>(`/api/employees/${id}/erase`, post()),
  setOnboarding: (id: number, patch: Partial<OnboardingFlags>) =>
    request<OnboardingFlags>(`/api/employees/${id}/onboarding`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  orgChart: () => request<{ roots: OrgNode[] }>('/api/orgchart'),
  onboarding: () => request<OnboardingLists>('/api/onboarding'),
};

/** URL of the CSV export honouring the given directory filters. */
export function exportCsvUrl(params: URLSearchParams): string {
  const query = params.toString();
  return `/api/employees/export.csv${query ? `?${query}` : ''}`;
}
