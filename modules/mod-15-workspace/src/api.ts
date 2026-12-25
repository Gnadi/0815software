import { STARTER_BOARD, type ActivityEvent, type Board, type PeerSummary, type Preferences, type ShellContext, type WidgetPlacement } from '../shared/types';
import { inLanguage } from './frame';
import { language, said, t } from './i18n';

export interface FieldError {
  field: string;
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
      const b = (await res.json()) as { error?: string; details?: FieldError[] };
      if (b.error) message = said(b.error);
      if (b.details) details = b.details.map((d) => ({ ...d, message: said(d.message) }));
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

export interface CatalogueModule {
  id: string;
  n: string;
  label: string;
  configured: boolean;
  embeddable: boolean;
  publicUrl: string | null;
  /** Opens from the browser's copy without a connection (src/frame.ts). */
  installable: boolean;
}

export interface CatalogueAction {
  id: string;
  label: string;
  source_module: string;
  source_list: string;
  target_module: string;
  available: boolean;
}

/**
 * Which credentials this deployment accepts. With SSO configured the logins
 * belong to PS-01 Identity, without it to this module's own admin account.
 */
/** `defaultCredentials`: the shipped admin login still works here — a development install. */
export type AuthMode = ({ sso: false } | { sso: true; org: string }) & { defaultCredentials: boolean };

export interface Catalogue {
  modules: CatalogueModule[];
  actions: CatalogueAction[];
  customers_configured: boolean;
  /** Is PS-01 validating logins? False means one shared account — see App.tsx. */
  identity_configured: boolean;
}

/**
 * The catalogue with its names in the reader's language. The one kept for a
 * start without a connection (App.tsx) stays as the server sent it, so whoever
 * changes the language in between does not meet the old one again.
 */
export const inWords = (catalogue: Catalogue): Catalogue => ({
  ...catalogue,
  modules: catalogue.modules.map((m) => ({ ...m, label: said(m.label) })),
  actions: catalogue.actions.map((a) => ({ ...a, label: said(a.label) })),
});

/** A board under its name — but the first one, which nobody has named yet, in the reader's language. */
export const boardName = (board: { name: string }): string => (board.name === STARTER_BOARD ? said(STARTER_BOARD) : board.name);

export interface PartyOption {
  id: number;
  name: string;
  vat_id: string | null;
}

export const api = {
  login: (username: string, password: string, otp?: string) =>
    request<{ ok: true; recovery_codes?: string[]; username: string }>('/api/login', post({ username, password, ...(otp ? { otp } : {}) })),
  logout: () => request<{ ok: true }>('/api/logout', post()),
  /** Which credentials this deployment accepts — readable before signing in. */
  authMode: () => request<AuthMode>('/api/auth-mode'),
  me: () => request<{ username: string }>('/api/me'),

  catalogue: () => request<Catalogue>('/api/catalogue'),

  boards: () => request<{ boards: Board[]; preferences: Preferences }>('/api/boards'),
  createBoard: (name: string) => request<Board>('/api/boards', post({ name })),
  renameBoard: (id: number, name: string) =>
    request<Board>(`/api/boards/${id}`, { method: 'PUT', body: JSON.stringify({ name }) }),
  deleteBoard: (id: number) => request<{ ok: true }>(`/api/boards/${id}`, { method: 'DELETE' }),
  setActiveBoard: (id: number) => request<{ ok: true }>(`/api/boards/${id}/active`, post()),

  addWidget: (boardId: number, widget: Record<string, unknown>) =>
    request<unknown>(`/api/boards/${boardId}/widgets`, post(widget)),
  removeWidget: (boardId: number, widgetId: number) =>
    request<{ ok: true }>(`/api/boards/${boardId}/widgets/${widgetId}`, { method: 'DELETE' }),
  saveLayout: (boardId: number, widgets: WidgetPlacement[]) =>
    request<Board>(`/api/boards/${boardId}/layout`, { method: 'PUT', body: JSON.stringify({ widgets }) }),

  setContext: (context: ShellContext) =>
    request<{ context: ShellContext }>('/api/context', { method: 'PUT', body: JSON.stringify(context) }),
  parties: (q: string) =>
    request<{ parties: PartyOption[]; configured: boolean }>(`/api/parties?q=${encodeURIComponent(q)}`),

  /** The modules write the labels, so they are asked in the reader's language. */
  summaries: async () => {
    const answer = await request<{ summaries: PeerSummary[]; context: ShellContext }>(`/api/summaries?lang=${language()}`);
    return { ...answer, summaries: answer.summaries.map((s) => (s.ok ? s : { ...s, problem: said(s.problem) })) };
  },
  activity: () =>
    request<{ events: ActivityEvent[]; configured: boolean; readable: boolean }>('/api/activity'),

  /** Opens the module at `path`, in the reader's language. */
  embedUrl: (moduleId: string, path: string) =>
    request<{ url: string }>(`/api/embed/${encodeURIComponent(moduleId)}?path=${encodeURIComponent(inLanguage(path))}`),

  runAction: (actionId: string, itemId: string) =>
    request<{ ok: true; message: string }>(`/api/actions/${encodeURIComponent(actionId)}`, post({ item_id: itemId })),
};
