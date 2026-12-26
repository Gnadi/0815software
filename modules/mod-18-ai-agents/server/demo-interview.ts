import type { WireMessage } from '@0815software/platform-clients';
import { msg } from '../shared/i18n.js';
import { said as spoken } from './language.js';

// ── The demo model's interview: a fixed script, so it can be tried and tested without AI ──

// In both languages: the person answers in the one their screen is in.
const DEMO_SCHEDULES: [RegExp, string][] = [
  [/\b(täglich|jeden (morgen|tag)|morgens|werktags|daily|every (morning|day|weekday)|weekdays)\b/i, 'CRON_TZ=Europe/Vienna 30 7 * * 1-5'],
  [/\b(wöchentlich|jede woche|montags?|weekly|every (week|monday)|mondays?)\b/i, 'CRON_TZ=Europe/Vienna 0 8 * * 1'],
  [/\b(monatlich|jeden monat|monatsanfang|monthly|every month)\b/i, 'CRON_TZ=Europe/Vienna 0 8 1 * *'],
];

/** What the demo model answers to an interview turn — deterministic, labelled as a demo. */
export function demoInterview(messages: readonly WireMessage[]): { reply: string; done: boolean; draft: Record<string, unknown> } {
  const said = messages.filter((m) => m.role === 'user').map((m) => m.content);
  const all = said.join('\n');
  const system = messages.find((m) => m.role === 'system')?.content ?? '';
  const actions = [...system.matchAll(/^- ([a-z0-9-]+\.[a-z0-9_]+): ([^—]+)—/gm)].map((m) => ({ name: m[1]!, module: m[2]!.trim() }));
  // By the module's English name or the company's: a person writes the one they read.
  const named = (module: string) => [module, spoken(module)].some((word) => all.toLowerCase().includes(word.toLowerCase()));
  const tools = actions.filter((a) => named(a.module)).map((a) => a.name);
  const cron = DEMO_SCHEDULES.find(([re]) => re.test(all))?.[1];
  const byHand = /\b(von hand|auf knopfdruck|manuell|by hand|manually)\b/i.test(all);
  const first = said[0] ?? '';
  const draft = {
    title: first.split(/[.!?\n]/)[0]!.split(/\s+/).slice(0, 6).join(' ').slice(0, 120),
    goal: first.slice(0, 1000),
    instructions: said.slice(1).join('\n').slice(0, 8000),
    tools,
    schedule_kind: cron ? 'cron' : 'manual',
    cron: cron ?? '',
    at: '',
    run_budget_cents: null,
  };
  if (!cron && !byHand) {
    return { reply: msg('(Demo) When should the agent run — daily, weekly, monthly or only by hand?'), done: false, draft };
  }
  return { reply: msg('(Demo) Thank you — the draft is ready. Check it in the form and save it there.'), done: true, draft };
}

