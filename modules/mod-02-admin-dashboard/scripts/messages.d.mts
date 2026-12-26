import type { Translation } from '../shared/i18n.js';

/** What `test/i18n.test.ts` asks of `messages.mjs` (copy-in): the script runs without a build, so its types stand here. */
export interface Texts {
  /** Text → the files it is in. */
  messages: Map<string, string[]>;
  server: Map<string, string[]>;
  /** Visible, but not through `t()`. */
  past: { file: string; line: number; text: string }[];
}
interface Keys {
  messages: string[];
  server: string[];
}
export function textsOfModule(root?: string): Texts;
export function languagesOf(root?: string): string[];
export function check(language: string, root?: string, texts?: Texts): Promise<{ missing: Keys; unused: Keys; wrong: string[] }>;
export function writeCatalog(file: string, language: string, catalog: { messages: Record<string, Translation>; server: Record<string, string> }, what: string): void;
