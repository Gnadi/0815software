/** PS-13 Browser — wire types shared by the service and its client. */

/**
 * Where a session may go, as the approval of the browser connector says
 * (PS-05 pins it; AI-AGENTS-BROWSER § 4, rules 1–3).
 */
export interface SiteRule {
  /** `public`: any public website except the block list; `list`: only the listed ones. */
  rule: 'public' | 'list';
  allowed_sites: string[];
  blocked_sites: string[];
  /** Where a person may take over to sign in — exact hostnames (§ 4b). */
  login_sites: string[];
  /** Whether a person may confirm a website not on the login list for themselves (default false). */
  self_confirm_logins: boolean;
  /**
   * Preview addresses a check agent tests (§ 4a): exact origins
   * (`http://preview.firma.intern:3000`), often inside the company network.
   * Reachable only where this service's own BROWSER_PREVIEW_ORIGINS names
   * them too — the approval alone never opens the network.
   */
  preview_sites?: string[];
}

/**
 * Derived from the session's events: `working` (the agent acts),
 * `needs_person` (sign-in, second factor, captcha, or the agent asked),
 * `confirm` (send, download or pay waits for a yes), `taken_over` (the person
 * operates it), `paused`, `closed`.
 */
export type SessionState = 'working' | 'needs_person' | 'confirm' | 'taken_over' | 'paused' | 'closed';

export type HelpReason = 'login' | 'second_factor' | 'captcha' | 'stuck';

/** What a yes would send, for the person to read; never recorded. */
export interface SendingView {
  to: string | null;
  method: string;
  fields: { name: string; value: string }[];
}

export interface SessionView {
  id: number;
  ref: string;
  person: string;
  state: SessionState;
  /** Where the browser is now — from the browser, never from the agent. */
  url: string | null;
  host: string | null;
  /** What it waits for, when it waits. `sending`: for a yes to a form or link, what goes where. */
  waiting: { reason: HelpReason | 'confirm'; host: string | null; what: string | null; login_allowed: boolean | null; sending: SendingView | null } | null;
  /** Signed in somewhere — remembered or by its person: from then on it holds what is behind that sign-in. */
  signed_in: boolean;
  /** While its person operates it: sign-in websites on screen, and whether they may type there. */
  sign_in_pages: { host: string; allowed: boolean }[];
  created_at: string;
  closes_at: string;
  events: { type: string; detail: Record<string, unknown> | null; actor: string; at: string }[];
}

/** What the agent asked for, and what it got. */
export type ActResult =
  | { status: 'done'; text: string }
  | { status: 'waiting'; wait: number; reason: HelpReason | 'confirm'; text: string }
  | { status: 'declined'; text: string; ended?: true };

/** A person's input while they operate the browser — forwarded, never logged. */
export type PersonInput =
  | { type: 'click'; x: number; y: number }
  | { type: 'scroll'; x: number; y: number; dy: number }
  | { type: 'key'; key: string }
  | { type: 'text'; text: string };

export interface FieldError {
  field: string;
  message: string;
}
