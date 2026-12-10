import type { PersonInput } from '../shared/types.js';

/**
 * The browser behind a session. The service decides — what may be opened,
 * typed, sent, who operates it — and an engine only does: the real one drives
 * Chromium (server/chromium.ts: Playwright MCP for the agent, the DevTools
 * protocol for the live picture and a person's input), the tests use a
 * scripted one. Nothing here knows about agents or modules.
 */

/** What an element is, before anything is done to it. */
export interface Target {
  /** A password or one-time-code field: the agent never types there. */
  secret: 'password' | 'one_time_code' | null;
  /** Clicking it (or pressing Enter in it) sends a form. */
  submits: boolean;
  /** It downloads a file, or opens a file picker. */
  download: boolean;
  upload: boolean;
  /** Its text reads like paying or ordering ("Jetzt kaufen", "Pay now"). */
  pays: boolean;
  /** What it says, for a confirmation the person reads. */
  label: string;
}

/** What the page is, after anything was done — the signs of a sign-in (§ 4b). */
export interface PageState {
  url: string;
  /** HTTP status of the main document, when known. */
  status: number | null;
  password: boolean;
  oneTimeCode: boolean;
  captcha: boolean;
}

export interface Tab {
  navigate(url: string): Promise<void>;
  /** The page as text with element references (`[ref=e12]`) — any model with tools can use it. */
  snapshot(): Promise<string>;
  inspect(ref: string): Promise<Target>;
  click(ref: string): Promise<void>;
  type(ref: string, text: string, submit: boolean): Promise<void>;
  select(ref: string, values: string[]): Promise<void>;
  back(): Promise<void>;
  state(): Promise<PageState>;
  /** The latest live picture (JPEG), only while someone watches; null when there is none yet. */
  frame(): Promise<Buffer | null>;
  /** A person's input while they operate it. */
  input(event: PersonInput): Promise<void>;
  /**
   * Downloads that finished since the last call, taken: the service decides
   * what may leave (server/files.ts). An engine cancels one past the size
   * limit itself, so a huge file never fills the disk.
   */
  downloads?(): Promise<{ name: string; content: Buffer | null; refused?: string }[]>;
  /**
   * Put a file into the file field `ref` (an `<input type=file>` or what
   * opens its picker). Only ever after the person's yes, with bytes the
   * caller handed over — never a path the agent named.
   */
  upload?(ref: string, name: string, content: Buffer): Promise<void>;
  /** What the page shows now, as a JPEG — evidence for a check (§ 4a). */
  screenshot?(): Promise<Buffer>;
  /** Cookies and storage of the sites signed in to (Playwright storage state), for "remember". */
  storageState(): Promise<string>;
  close(): Promise<void>;
}

export interface Engine {
  /**
   * A fresh browser with an empty profile (or a remembered storage state).
   * `allow` is asked for EVERY document the browser is about to load —
   * typed, clicked, redirected — and the engine refuses what it rejects.
   */
  open(options: {
    allow: (url: string) => boolean;
    /** Asked for every other request a page makes (images, scripts, XHR); unset — all go. */
    reachable?: (url: string) => boolean;
    storageState?: string;
  }): Promise<Tab>;
}
