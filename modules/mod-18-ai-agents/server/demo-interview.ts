import type { WireMessage } from '@0815software/platform-clients';

// ── The demo model's interview: a fixed script, so it can be tried and tested without AI ──

const DEMO_SCHEDULES: [RegExp, string][] = [
  [/\b(täglich|jeden (morgen|tag)|morgens|werktags)\b/i, 'CRON_TZ=Europe/Vienna 30 7 * * 1-5'],
  [/\b(wöchentlich|jede woche|montags?)\b/i, 'CRON_TZ=Europe/Vienna 0 8 * * 1'],
  [/\b(monatlich|jeden monat|monatsanfang)\b/i, 'CRON_TZ=Europe/Vienna 0 8 1 * *'],
];

/** What the demo model answers to an interview turn — deterministic, labelled as a demo. */
export function demoInterview(messages: readonly WireMessage[]): { reply: string; done: boolean; draft: Record<string, unknown> } {
  const said = messages.filter((m) => m.role === 'user').map((m) => m.content);
  const all = said.join('\n');
  const system = messages.find((m) => m.role === 'system')?.content ?? '';
  const actions = [...system.matchAll(/^- ([a-z0-9-]+\.[a-z0-9_]+): ([^—]+)—/gm)].map((m) => ({ name: m[1]!, module: m[2]!.trim().toLowerCase() }));
  const tools = actions.filter((a) => all.toLowerCase().includes(a.module)).map((a) => a.name);
  const cron = DEMO_SCHEDULES.find(([re]) => re.test(all))?.[1];
  const byHand = /\b(von hand|auf knopfdruck|manuell)\b/i.test(all);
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
    return { reply: '(Demo) Wann soll der Agent laufen — täglich, wöchentlich, monatlich oder nur von Hand?', done: false, draft };
  }
  return { reply: '(Demo) Danke — der Entwurf steht. Prüfe ihn im Formular und speichere ihn dort.', done: true, draft };
}

