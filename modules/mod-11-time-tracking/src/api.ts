import type { AccessLevel } from './access';
import type { PageRequest } from './paging';
import type {
  BoardTask,
  CalendarDay,
  CalendarRow,
  DaySheet,
  Employee,
  ExportProfileInfo,
  FieldError,
  FlexAccount,
  FlexDay,
  FlexEntry,
  LeaveBalance,
  LeaveEntitlement,
  LeaveRequest,
  LeaveSettings,
  MyOverview,
  ReminderSent,
  RunningTimer,
  TimerSettings,
  TimerStopResult,
  Milestone,
  Project,
  ProjectProgress,
  TaskEvent,
  TaskStatus,
  TimeEntry,
  TimesheetDetail,
  TimesheetRow,
  ScheduleCorrection,
  WorkSchedule,
} from '../shared/types';
import type { BankAccount, ClaimDetail, ExpenseClaim, ExpenseMileage, ExpenseRate, ExpenseReceipt, ExpenseSettings, ExpenseTrip } from '../shared/expense-types';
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
    headers: init?.body && !init.headers ? { 'Content-Type': 'application/json' } : undefined,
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

function post(values?: Record<string, unknown>): RequestInit & { method: string } {
  return { method: 'POST', body: JSON.stringify(values ?? {}) };
}
function put(values: Record<string, unknown>): RequestInit & { method: string } {
  return { method: 'PUT', body: JSON.stringify(values) };
}

export interface SummaryResponse {
  from: string;
  to: string;
  by_project: import('../shared/types').ProjectRollup[];
  by_employee: import('../shared/types').EmployeeRollup[];
  total_minutes: number;
  billable_minutes: number;
  billable_cents: number;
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

/**
 * The largest page: for work lists a person acts on as a whole — what waits
 * for a decision, one's own unclaimed items, one's absences in a year. They
 * stay well under it; a screen says so when one does not.
 */
export const WORKLIST: PageRequest = { limit: 200, offset: 0 };

export const api = {
  login: (username: string, password: string, otp?: string) =>
    request<{ ok: true; recovery_codes?: string[] }>('/api/login', post({ username, password, ...(otp ? { otp } : {}) })),
  logout: () => request<{ ok: true }>('/api/logout', { method: 'POST' }),
  /** Which credentials this deployment accepts — readable before signing in. */
  authMode: () => request<AuthMode>('/api/auth-mode'),
  me: () => request<{ username: string; access: AccessLevel; employee_id: number | null }>('/api/me'),

  projects: (activeOnly = false) =>
    request<{ projects: Project[] }>(`/api/projects${activeOnly ? '?active=1' : ''}`),
  createProject: (v: Record<string, unknown>) => request<Project>('/api/projects', post(v)),
  updateProject: (id: number, v: Record<string, unknown>) => request<Project>(`/api/projects/${id}`, put(v)),
  deleteProject: (id: number) => request<{ ok: true }>(`/api/projects/${id}`, { method: 'DELETE' }),
  createTask: (projectId: number, name: string) =>
    request<Project>(`/api/projects/${projectId}/tasks`, post({ name })),
  updateTask: (id: number, v: Record<string, unknown>) => request<{ ok: true }>(`/api/tasks/${id}`, put(v)),
  deleteTask: (id: number) => request<{ ok: true }>(`/api/tasks/${id}`, { method: 'DELETE' }),

  employees: () => request<{ employees: Employee[] }>('/api/employees'),
  createEmployee: (v: Record<string, unknown>) => request<Employee>('/api/employees', post(v)),
  updateEmployee: (id: number, v: Record<string, unknown>) => request<Employee>(`/api/employees/${id}`, put(v)),
  eraseEmployee: (id: number) => request<Employee>(`/api/employees/${id}/erase`, post({})),
  deleteEmployee: (id: number) => request<{ ok: true }>(`/api/employees/${id}`, { method: 'DELETE' }),

  day: (employeeId: number, date: string) =>
    request<DaySheet>(`/api/day?employee_id=${employeeId}&date=${date}`),
  createEntry: (v: Record<string, unknown>) => request<TimeEntry>('/api/entries', post(v)),
  updateEntry: (id: number, v: Record<string, unknown>) => request<TimeEntry>(`/api/entries/${id}`, put(v)),
  deleteEntry: (id: number) => request<{ ok: true }>(`/api/entries/${id}`, { method: 'DELETE' }),

  timesheets: (employeeId: number) =>
    request<{ timesheets: TimesheetRow[] }>(`/api/timesheets?employee_id=${employeeId}`),
  timesheet: (employeeId: number, weekStart: string) =>
    request<TimesheetDetail>(`/api/timesheets/${employeeId}/${weekStart}`),
  submitWeek: (employeeId: number, weekStart: string) =>
    request<TimesheetDetail>('/api/timesheets/submit', post({ employee_id: employeeId, week_start: weekStart })),
  withdrawWeek: (employeeId: number, weekStart: string) =>
    request<TimesheetDetail>('/api/timesheets/withdraw', post({ employee_id: employeeId, week_start: weekStart })),
  approveWeek: (employeeId: number, weekStart: string, note: string | null) =>
    request<TimesheetDetail>('/api/timesheets/approve', post({ employee_id: employeeId, week_start: weekStart, note })),
  rejectWeek: (employeeId: number, weekStart: string, note: string | null) =>
    request<TimesheetDetail>('/api/timesheets/reject', post({ employee_id: employeeId, week_start: weekStart, note })),

  summary: (from: string, to: string) =>
    request<SummaryResponse>(`/api/summary?from=${from}&to=${to}`),
  exportProfiles: () => request<{ profiles: ExportProfileInfo[] }>('/api/export/profiles'),

  leaveRequests: (query: { year?: number; employee_id?: number; to_decide?: boolean }, page: PageRequest = WORKLIST) => {
    const params = pageQuery(page);
    if (query.year) params.set('year', String(query.year));
    if (query.employee_id) params.set('employee_id', String(query.employee_id));
    if (query.to_decide) params.set('to_decide', '1');
    return request<Paged<{ requests: LeaveRequest[] }>>(`/api/leave/requests?${params.toString()}`);
  },
  requestLeave: (v: Record<string, unknown>) => request<LeaveRequest>('/api/leave/requests', post(v)),
  approveLeave: (id: number, note: string | null) => request<LeaveRequest>(`/api/leave/requests/${id}/approve`, post({ note })),
  rejectLeave: (id: number, note: string) => request<LeaveRequest>(`/api/leave/requests/${id}/reject`, post({ note })),
  withdrawLeave: (id: number) => request<LeaveRequest>(`/api/leave/requests/${id}/withdraw`, post()),
  /** A new last day, or null: the absence did not happen. */
  correctLeave: (id: number, endDate: string | null, note: string | null) =>
    request<LeaveRequest>(`/api/leave/requests/${id}/correct`, post(endDate === null ? { cancel: true, note } : { end_date: endDate, note })),
  certifyLeave: (id: number) => request<LeaveRequest>(`/api/leave/requests/${id}/certificate`, post()),
  leaveBalance: (employeeId: number, year: number) =>
    request<LeaveBalance>(`/api/leave/balance?employee_id=${employeeId}&year=${year}`),
  entitlements: (employeeId: number, year: number) =>
    request<{ entitlements: LeaveEntitlement[] }>(`/api/employees/${employeeId}/entitlements?year=${year}`),
  addEntitlement: (employeeId: number, v: Record<string, unknown>) =>
    request<LeaveEntitlement>(`/api/employees/${employeeId}/entitlements`, post(v)),
  leaveCalendar: (month: string) =>
    request<{ month: string; days: CalendarDay[]; rows: CalendarRow[] }>(`/api/leave/calendar?month=${month}`),
  holidays: (year: number) => request<{ year: number; holidays: { date: string; name: string }[] }>(`/api/leave/holidays?year=${year}`),
  leaveSettings: () =>
    request<{ settings: LeaveSettings; updated_at: string | null; updated_by: string | null }>('/api/leave/settings'),
  saveLeaveSettings: (v: LeaveSettings) =>
    request<{ settings: LeaveSettings; updated_at: string | null; updated_by: string | null }>('/api/leave/settings', put({ ...v })),

  schedules: (employeeId: number) => request<{ schedules: WorkSchedule[]; corrections: ScheduleCorrection[] }>(`/api/employees/${employeeId}/schedules`),
  removeSchedule: (employeeId: number, v: { valid_from: string; note: string | null }) => request<unknown>(`/api/employees/${employeeId}/schedules/remove`, post(v)),
  addSchedule: (employeeId: number, v: Record<string, unknown>) =>
    request<WorkSchedule>(`/api/employees/${employeeId}/schedules`, post(v)),
  flexAccount: (employeeId: number) => request<FlexAccount>(`/api/flex/account?employee_id=${employeeId}`),
  flexDays: (employeeId: number, month: string) =>
    request<{ month: string; days: FlexDay[] }>(`/api/flex/days?employee_id=${employeeId}&month=${month}`),
  flexOverview: () =>
    request<{
      as_of: string;
      rows: { employee_id: number; employee_name: string; balance: number; over_cap: number; under_floor: number; days_over_max: number; left_on: string | null }[];
    }>('/api/flex/overview'),
  flexEntries: (employeeId: number) => request<{ entries: FlexEntry[] }>(`/api/employees/${employeeId}/flex-entries`),
  addFlexEntry: (employeeId: number, v: Record<string, unknown>) =>
    request<FlexEntry>(`/api/employees/${employeeId}/flex-entries`, post(v)),
  // ── Expenses (server/expenses.ts) ─────────────────────────────────────
  expenseSettings: () => request<ExpenseSettingsState>('/api/expenses/settings'),
  saveExpenseSettings: (v: Record<string, unknown>) => request<ExpenseSettingsState>('/api/expenses/settings', put(v)),
  ratesInForce: (date?: string) => request<RatesInForce>(`/api/expenses/rates/in-force${date ? `?date=${date}` : ''}`),
  expenseRates: (kind?: string) => request<{ rates: ExpenseRate[] }>(`/api/expenses/rates${kind ? `?kind=${kind}` : ''}`),
  addExpenseRate: (v: Record<string, unknown>) => request<ExpenseRate>('/api/expenses/rates', post(v)),
  trips: (q: ItemQuery = {}, page: PageRequest = WORKLIST) => request<Paged<{ trips: ExpenseTrip[] }>>(`/api/expenses/trips?${itemQuery(q, page)}`),
  createTrip: (v: Record<string, unknown>) => request<ExpenseTrip>('/api/expenses/trips', post(v)),
  updateTrip: (id: number, v: Record<string, unknown>) => request<ExpenseTrip>(`/api/expenses/trips/${id}`, put(v)),
  deleteTrip: (id: number) => request<{ ok: true }>(`/api/expenses/trips/${id}`, { method: 'DELETE' }),
  mileage: (q: ItemQuery = {}, page: PageRequest = WORKLIST) => request<Paged<{ mileage: ExpenseMileage[] }>>(`/api/expenses/mileage?${itemQuery(q, page)}`),
  createMileage: (v: Record<string, unknown>) => request<ExpenseMileage>('/api/expenses/mileage', post(v)),
  deleteMileage: (id: number) => request<{ ok: true }>(`/api/expenses/mileage/${id}`, { method: 'DELETE' }),
  receipts: (q: ItemQuery = {}, page: PageRequest = WORKLIST) => request<Paged<{ receipts: ExpenseReceipt[] }>>(`/api/expenses/receipts?${itemQuery(q, page)}`),
  createReceipt: (v: Record<string, unknown>) => request<ExpenseReceipt>('/api/expenses/receipts', post(v)),
  deleteReceipt: (id: number) => request<{ ok: true }>(`/api/expenses/receipts/${id}`, { method: 'DELETE' }),
  /** The picture, as bytes: the server tells a JPEG from a PDF by its first bytes. */
  uploadReceiptFile: (id: number, file: Blob) =>
    request<ExpenseReceipt>(`/api/expenses/receipts/${id}/file`, { method: 'PUT', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' } }),
  claims: (q: { employee_id?: number; status?: string; to_decide?: boolean } = {}, page: PageRequest = WORKLIST, signal?: AbortSignal) => {
    const p = pageQuery(page);
    if (q.employee_id) p.set('employee_id', String(q.employee_id));
    if (q.status) p.set('status', q.status);
    if (q.to_decide) p.set('to_decide', '1');
    return request<Paged<{ claims: ExpenseClaim[] }>>(`/api/expenses/claims?${p.toString()}`, { signal });
  },
  claim: (id: number) => request<ClaimDetail>(`/api/expenses/claims/${id}`),
  submitClaim: (v: Record<string, unknown>) => request<ClaimDetail>('/api/expenses/claims', post(v)),
  approveClaim: (id: number, note: string | null) => request<ClaimDetail>(`/api/expenses/claims/${id}/approve`, post({ note })),
  rejectClaim: (id: number, note: string) => request<ClaimDetail>(`/api/expenses/claims/${id}/reject`, post({ note })),
  withdrawClaim: (id: number) => request<ClaimDetail>(`/api/expenses/claims/${id}/withdraw`, post()),
  markClaimPaid: (id: number, reference: string | null) => request<ClaimDetail>(`/api/expenses/claims/${id}/paid`, post({ reference })),
  handover: () => request<{ claims: { number: string; title: string; employee_name: string; approved_at: string; total_cents: number; has_bank_account: boolean }[] }>('/api/expenses/handover'),
  bankAccount: (employeeId?: number) => request<{ account: BankAccount | null; history: BankAccount[] }>(`/api/expenses/bank-account${employeeId ? `?employee_id=${employeeId}` : ''}`),
  saveBankAccount: (v: Record<string, unknown>) => request<{ account: BankAccount; history: BankAccount[] }>('/api/expenses/bank-account', put(v)),
};

/** The timer, the person's overview, and the office's reminder settings. */
export const timer = {
  get: (employeeId?: number) => request<{ timer: RunningTimer | null }>(`/api/timer${employeeId ? `?employee_id=${employeeId}` : ''}`),
  start: (v: Record<string, unknown>) => request<{ timer: RunningTimer; stopped: TimerStopResult | null }>('/api/timer/start', post(v)),
  update: (v: Record<string, unknown>) => request<{ timer: RunningTimer }>('/api/timer', put(v)),
  stop: (v: Record<string, unknown>) => request<TimerStopResult>('/api/timer/stop', post(v)),
  discard: (v: Record<string, unknown>) => request<{ ok: true }>('/api/timer/discard', post(v)),
  overview: () => request<MyOverview>('/api/my-overview'),
  settings: () =>
    request<{ settings: TimerSettings; updated_at: string | null; updated_by: string | null; notification_configured: boolean }>('/api/settings/timer'),
  saveSettings: (v: TimerSettings) =>
    request<{ settings: TimerSettings; updated_at: string | null; updated_by: string | null; notification_configured: boolean }>('/api/settings/timer', put(v as unknown as Record<string, unknown>)),
  reminders: () =>
    request<{ sent: ReminderSent[]; due: { kind: string; name: string; email: string; ref: string; subject: string }[]; notification_configured: boolean }>('/api/reminders'),
  runReminders: () => request<{ sent: ReminderSent[] }>('/api/reminders/run', post()),
};

export const planning = {
  portfolio: (archived = false) => request<{ projects: ProjectProgress[] }>(`/api/portfolio${archived ? '?archived=1' : ''}`),
  board: (projectId: number) =>
    request<{ progress: ProjectProgress; milestones: Milestone[]; tasks: BoardTask[] }>(`/api/projects/${projectId}/board`),
  myTasks: (done = false) => request<{ tasks: BoardTask[] }>(`/api/my-tasks${done ? '?done=1' : ''}`),
  task: (id: number) => request<{ task: BoardTask; events: TaskEvent[] }>(`/api/tasks/${id}`),
  plan: (id: number, v: Record<string, unknown>) => request<BoardTask>(`/api/tasks/${id}/plan`, put(v)),
  move: (id: number, status: TaskStatus, note?: string) => request<BoardTask>(`/api/tasks/${id}/status`, post({ status, note })),
  addMilestone: (projectId: number, v: Record<string, unknown>) => request<Milestone>(`/api/projects/${projectId}/milestones`, post(v)),
  deleteMilestone: (id: number) => request<{ ok: true }>(`/api/milestones/${id}`, { method: 'DELETE' }),

};

export interface ItemQuery {
  employee_id?: number;
  /** Only items no claim holds. */
  open?: boolean;
}

function itemQuery(q: ItemQuery, page: PageRequest): string {
  const p = pageQuery(page);
  if (q.employee_id) p.set('employee_id', String(q.employee_id));
  if (q.open) p.set('open', '1');
  return p.toString();
}

export interface ExpenseSettingsState {
  settings: ExpenseSettings;
  updated_at: string | null;
  updated_by: string | null;
  /** PS-03 is wired: mails go out. */
  notifications: boolean;
}

export interface RatesInForce {
  date: string;
  domestic: { kind: string; label: string; amount_cents: number | null }[];
  countries: { country: string; day_cents: number | null; night_cents: number | null }[];
}

/** URL of a receipt's picture (shown to its person and the office only). */
export function receiptFileUrl(id: number): string {
  return `/api/expenses/receipts/${id}/file`;
}

/** URL of the payroll export of approved (or paid) claims. */
export function expensesCsvUrl(status: 'approved' | 'paid', from?: string, to?: string): string {
  const p = new URLSearchParams({ status });
  if (from) p.set('from', from);
  if (to) p.set('to', to);
  return `/api/expenses/export.csv?${p.toString()}`;
}

/** URL of the month's flexitime CSV for payroll. */
export function flexCsvUrl(month: string): string {
  return `/api/export/flex.csv?month=${month}`;
}

/** URL of the CSV export for a profile over a date range. */
export function exportCsvUrl(profile: string, from: string, to: string): string {
  return `/api/export/timesheets.csv?profile=${encodeURIComponent(profile)}&from=${from}&to=${to}`;
}
