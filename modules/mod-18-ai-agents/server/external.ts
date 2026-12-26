import { ServiceError, type BrowserActResult, type BrowserFile, type GatewayAction, type GatewayCallResult, type IntegrationClient } from '@0815software/platform-clients';
import { msg } from '../shared/i18n.js';
import type { CatalogueEntry, Connectors } from './connectors.js';
import type { OfferedTool, RunContext } from './runs.js';
import { OutcomeUnknown, type ProposalExecutor } from './proposals.js';
import { BrowserGone, PauseRun, type BrowserPause } from './pauses.js';

/**
 * Connectors outside the stack as an agent's actions (docs/AI-AGENTS-PLAN.md
 * § 5, § 6): Microsoft 365, any approved remote MCP server — whatever the
 * admin approved in PS-05's gateway. PS-05 pins each approved version and
 * checks it on every call; this module only offers what PS-05 lists as
 * approved, with the text that was approved, and calls through it with the
 * run's person, never with a key of its own.
 *
 * An action is named `<prefix>.<action>` like a module's (`m365.mail_search`).
 * Microsoft 365 through Graph and through Work IQ share their names: when
 * both are approved, a run takes the one the person can use, Graph first if
 * both — the agent does not change when the admin switches.
 */

/** The part of the PS-05 client this needs — the tests answer it themselves. */
export type GatewayApi = Pick<IntegrationClient, 'gatewayCatalogue' | 'callAction'> & Partial<Pick<IntegrationClient, 'browserWait' | 'browserClose' | 'takeBrowserFiles' | 'giveBrowserFile'>>;

/**
 * A browser action waits for its person (docs/AI-AGENTS-BROWSER.md § 4b):
 * to sign in, or to say yes before something is sent, downloaded or paid.
 * The run waits with it — at most this long, then it **pauses**
 * (server/pauses.ts): the browser stays open, and the run goes on when its
 * person gives it back or resumes it. Thirty minutes, as decided (§ 4b) —
 * PS-13's own limit (BROWSER_MAX_MINUTES, default 60) still ends the
 * session, and a run resumed after that starts again.
 */
export const BROWSER_WAIT_MS = 30 * 60_000;

export interface ExternalOptions {
  /** Tell the person their browser waits for them (PS-03); the screen is `/screens/<session>`. */
  onBrowserWait?: (run: RunContext, wait: { session: number; wait: number; reason: string; text: string }) => void;
  /** How long a run waits for its person, or for a free browser; tests shorten it. */
  browserWaitMs?: number;
  /** How often a run asks again while every browser is busy; tests shorten it. */
  browserBusyRetryMs?: number;
  now?: () => number;
  /** The files the person gave this run's execution to upload (server/execution-files.ts): listed to the model by name. */
  uploadable?: (run: RunContext) => { id: number; name: string; type: string; size: number }[];
  /** One of them, with its bytes; null if it is not this run's. */
  uploadFile?: (run: RunContext, id: number) => { name: string; content: Buffer } | null;
  /** Attach what the run's browser downloaded to the run (server/run-files.ts). */
  keepFiles?: (run: RunContext, files: BrowserFile[]) => void;
}

export interface External {
  resume(run: RunContext, name: string, pause: BrowserPause): Promise<{ output: string; costMicrocents?: number }>;
  catalogue(person: string): Promise<{ actions: (CatalogueEntry & { ready: boolean; reason: string | null })[]; problems: string[] }>;
  tools(run: RunContext, names: readonly string[]): Promise<OfferedTool[]>;
  call(run: RunContext, name: string, args: Record<string, unknown>): Promise<{ output: string; costMicrocents?: number }>;
  execute: ProposalExecutor['execute'];
  finish(run: RunContext): Promise<void>;
}

/** PS-05 says every browser is busy (429 marked `browser: busy`) — not the daily limit, which also is 429. */
function browsersBusy(err: unknown): boolean {
  if (!(err instanceof ServiceError) || err.status !== 429) return false;
  const details = (err.body as { details?: { field: string; message: string }[] } | undefined)?.details ?? [];
  return details.some((d) => d.field === 'browser' && d.message === 'busy');
}

function describe(err: unknown): string {
  const details = err instanceof ServiceError ? ((err.body as { details?: { field: string; message: string }[] } | undefined)?.details ?? []) : [];
  const message = (err as Error).message;
  return details.length > 0 ? `${message}: ${details.map((d) => d.message).join('; ')}` : message;
}

/**
 * A failed write that may have been carried out all the same: PS-05 says so
 * (504), broke down itself (500), or did not answer in time. Any other status
 * is a refusal, and a connection refused never carried anything.
 */
function mayHaveArrived(err: unknown): boolean {
  if (err instanceof ServiceError) return err.status === 504 || err.status === 500;
  const cause = (err as { cause?: { code?: string } }).cause;
  return cause?.code !== 'ECONNREFUSED' && cause?.code !== 'ENOTFOUND';
}

/** The connector a name resolves to for a person: one they can use, Graph before Work IQ, then the oldest. */
function pick(actions: GatewayAction[]): Map<string, GatewayAction> {
  const chosen = new Map<string, GatewayAction>();
  const rank = (a: GatewayAction) => (a.ready ? 0 : 2) + (a.kind === 'm365_graph' ? 0 : 1);
  for (const a of [...actions].sort((x, y) => rank(x) - rank(y) || x.connector_id - y.connector_id)) {
    if (!chosen.has(a.action)) chosen.set(a.action, a);
  }
  return chosen;
}

const runRef = (run: RunContext) => `mod-18:run-${run.runId}`;
/** The name this module gives PS-05 for an agent — remembered sign-ins are bound to it. */
export const agentRef = (agentId: number) => `mod-18:agent-${agentId}`;

export function createExternal(api: GatewayApi, options: ExternalOptions = {}): External {
  const now = options.now ?? Date.now;
  const waitMs = options.browserWaitMs ?? BROWSER_WAIT_MS;
  const busyRetryMs = options.browserBusyRetryMs ?? 10_000;
  // The browser connectors a run used: closed when it ends.
  const browsers = new Map<number, Set<number>>();

  /**
   * Wait for the person's answer, as long as the run is alive and the limit
   * allows; past it the run pauses (PauseRun). `told`: the person was already
   * told about this wait — a resumed run does not tell them again.
   */
  async function untilAnswered(run: RunContext, action: GatewayAction, first: BrowserActResult, told = false): Promise<BrowserActResult> {
    let result = first;
    let failures = 0;
    const until = now() + waitMs;
    if (!told) options.onBrowserWait?.(run, { session: first.session ?? 0, wait: first.wait ?? 0, reason: first.reason ?? 'stuck', text: first.text });
    while (result.status === 'waiting' && result.wait !== undefined) {
      if (run.cancelled?.()) return { status: 'declined', text: 'The run was cancelled' };
      const left = until - now();
      if (!api.browserWait) return { status: 'declined', text: `${first.text} — this module cannot wait for the person here; say so in the report` };
      if (left <= 0) throw new PauseRun({ wait: result.wait, session: first.session ?? 0, text: result.text });
      let answer: { result: BrowserActResult };
      try {
        answer = await api.browserWait({ connector_id: action.connector_id, person: run.person, run_id: runRef(run), wait: result.wait, timeout_ms: Math.min(20_000, left) });
        failures = 0;
      } catch (err) {
        // A session or wait PS-05 or PS-13 no longer knows will not come back: no retry.
        if (err instanceof ServiceError && (err.status === 404 || err.status === 410)) throw err;
        // One dropped long-poll must not throw away a person's half-done
        // sign-in; three in a row mean PS-05 or PS-13 is really gone.
        if (++failures >= 3) throw err;
        await new Promise((r) => setTimeout(r, 1_000));
        continue;
      }
      // Given back on a page that still wants a sign-in: a new wait, told again.
      if (answer.result.status === 'waiting' && answer.result.wait !== result.wait) options.onBrowserWait?.(run, { session: first.session ?? 0, wait: answer.result.wait ?? 0, reason: answer.result.reason ?? 'stuck', text: answer.result.text });
      result = { ...answer.result, session: first.session };
    }
    return result;
  }

  /** What a settled browser answer tells the model: the page, or why not. */
  const toOutput = (settled: BrowserActResult) => ({ output: settled.status === 'done' ? settled.text : JSON.stringify({ status: settled.status, note: settled.text }) });

  // What tools() settled for a run: the connector behind each name. A call
  // never resolves a name anew — the run uses what it was offered.
  const settled = new Map<number, Map<string, GatewayAction>>();

  return {
    async catalogue(person) {
      let actions: GatewayAction[];
      try {
        actions = (await api.gatewayCatalogue(person)).actions;
      } catch (err) {
        return { actions: [], problems: [msg(`The connector gateway (PS-05) did not answer: ${(err as Error).message}`)] };
      }
      return {
        actions: [...pick(actions).values()]
          // Writing ones too: a run turns them into proposals (server/proposals.ts).
          .map((a) => ({
            name: a.action,
            module: `connector:${a.connector_id}`,
            module_label: a.connector,
            title: a.title,
            description: a.description,
            access: a.access,
            ready: a.ready,
            reason: a.reason,
          })),
        problems: [],
      };
    },

    async tools(run, names) {
      if (names.length === 0) return [];
      let actions: GatewayAction[];
      try {
        actions = (await api.gatewayCatalogue(run.person)).actions;
      } catch {
        // Left out: the runner tells the model, and the report says so.
        return [];
      }
      const usable = new Map([...pick(actions)].filter(([name, a]) => names.includes(name) && a.ready));
      settled.set(run.runId, usable);
      // Only recent runs are remembered; a run's calls follow its tools() within minutes.
      if (settled.size > 200) settled.delete(settled.keys().next().value!);
      // Uploading names the person's files for this agent — names only, never their content.
      const files = options.uploadable?.(run) ?? [];
      const filesNote = (a: GatewayAction) =>
        a.kind === 'browser' && a.name === 'upload'
          ? files.length > 0
            ? ` Files you were given: ${files.map((f) => `doc-${f.id} “${f.name}” (${Math.ceil(f.size / 1024)} KB)`).join('; ')}.`
            : ' You were given no files: do not use this.'
          : '';
      return [...usable.values()].map((a) => ({
        name: a.action,
        title: a.title,
        // Only the approved text, marked as coming from outside.
        description: `${a.connector}: ${a.description}${filesNote(a)}`,
        input_schema: a.input_schema,
        access: a.access,
      }));
    },

    async call(run, name, args) {
      const action = settled.get(run.runId)?.get(name);
      if (!action) throw new Error(`The action ${name} is not available in this run`);
      if (action.kind === 'browser' && action.name === 'upload') {
        // The model names one of the person's files; its bytes go to the browser
        // from here, and the browser hands back the handle the action takes.
        const id = /^doc-(\d+)$/.exec(String(args.file ?? ''))?.[1];
        const file = id ? options.uploadFile?.(run, Number(id)) : null;
        if (!file) return { output: JSON.stringify({ status: 'declined', note: 'No such file: name one of the files you were given, like doc-3' }) };
        if (!api.giveBrowserFile) return { output: JSON.stringify({ status: 'declined', note: 'Uploading is not available here; say so in the report' }) };
        try {
          const given = await api.giveBrowserFile({ connector_id: action.connector_id, person: run.person, run_id: runRef(run), name: file.name, content: file.content.toString('base64') });
          args = { ...args, file: given.file.file };
        } catch (err) {
          if (err instanceof ServiceError && err.status === 404) return { output: JSON.stringify({ status: 'declined', note: 'Open the page with the file field first' }) };
          return { output: JSON.stringify({ status: 'declined', note: `The file could not be handed to the browser: ${describe(err)}` }) };
        }
      }
      const ask = () =>
        api.callAction({
          connector_id: action.connector_id,
          action: action.name,
          arguments: args,
          person: run.person,
          run_id: runRef(run),
          company_data: run.companyData,
          ...(run.agentId !== undefined ? { agent: agentRef(run.agentId) } : {}),
        });
      let result: GatewayCallResult;
      if (action.kind !== 'browser') result = await ask();
      else {
        // Every browser busy: the run waits its turn rather than telling the
        // model "no browser" — which invites it to improvise a way round.
        const until = now() + waitMs;
        for (;;) {
          try {
            result = await ask();
            break;
          } catch (err) {
            if (!browsersBusy(err)) throw err;
            if (run.cancelled?.()) return { output: JSON.stringify({ status: 'declined', note: 'The run was cancelled' }) };
            if (now() >= until) {
              return {
                output: JSON.stringify({
                  status: 'declined',
                  note: `No browser became free within ${Math.round(waitMs / 60_000)} minutes. Stop here: do not try to reach the website another way; say in the report that the browser was busy.`,
                }),
              };
            }
            await new Promise((r) => setTimeout(r, busyRetryMs));
          }
        }
      }
      if (action.kind === 'browser') {
        browsers.set(run.runId, (browsers.get(run.runId) ?? new Set()).add(action.connector_id));
        const first = result.result as BrowserActResult;
        const settled = first.status === 'waiting' ? await untilAnswered(run, action, first) : first;
        // The page, or why not: the model reads text, not our envelope.
        return toOutput(settled);
      }
      // A web search has a price; it goes into the run's cost (invariant 1).
      return { output: result.text, costMicrocents: result.cost_microcents ?? 0 };
    },

    async resume(run, name, pause) {
      const action = settled.get(run.runId)?.get(name);
      // Withdrawn meanwhile, or no longer the person's: the browser it waited in is not theirs to go on in.
      if (!action || action.kind !== 'browser') throw new BrowserGone(`The action ${name} is no longer available`);
      browsers.set(run.runId, (browsers.get(run.runId) ?? new Set()).add(action.connector_id));
      let result: BrowserActResult;
      try {
        result = await untilAnswered(run, action, { status: 'waiting', wait: pause.wait, session: pause.session, text: pause.text }, true);
      } catch (err) {
        // PS-05 or PS-13 no longer knows the session or the wait (restarted, cleaned up): gone all the same.
        if (err instanceof ServiceError && (err.status === 404 || err.status === 410)) throw new BrowserGone('The browser had already closed');
        throw err;
      }
      if (result.status === 'declined' && result.ended) throw new BrowserGone('The browser had already closed');
      return toOutput(result);
    },

    async finish(run) {
      const used = browsers.get(run.runId);
      browsers.delete(run.runId);
      for (const connectorId of used ?? []) {
        // The downloads first: closing the browser forgets them. A failure here
        // loses the attachment, never the run — the report says what it found.
        const taken = await api.takeBrowserFiles?.({ connector_id: connectorId, person: run.person, run_id: runRef(run) }).catch(() => null);
        if (taken && taken.files.length > 0) {
          try {
            options.keepFiles?.(run, taken.files);
          } catch (err) {
            console.warn('[mod-18] keeping a run’s downloads failed:', (err as Error).message);
          }
        }
        // Best effort: PS-13 closes it after its time anyway.
        await api.browserClose?.({ connector_id: connectorId, person: run.person, run_id: runRef(run) }).catch(() => undefined);
      }
      settled.delete(run.runId);
    },

    async execute(person, name, args, ref, once) {
      // Resolved anew for the person approving: the connector they can use
      // NOW, still approved, the action still writing — not what a run saw days ago.
      const action = pick((await api.gatewayCatalogue(person)).actions).get(name);
      if (!action) throw new Error(msg(`The action ${name} is no longer approved`));
      if (!action.ready) throw new Error(action.reason ?? msg(`The action ${name} cannot be used now`));
      try {
        const result: GatewayCallResult = await api.callAction({ connector_id: action.connector_id, action: action.name, arguments: args, person, run_id: ref, approved_by: person, idempotency_key: once.key, repeat: once.repeat });
        return { output: result.text };
      } catch (err) {
        // The person corrects the proposal from this: say which field, not just "Validation failed".
        if (mayHaveArrived(err)) throw new OutcomeUnknown(describe(err));
        throw new Error(describe(err));
      }
    },
  };
}

/**
 * The 0815 modules and the connectors as one host for runs and the form.
 * A module owns its slug: a connector whose prefix is a module's slug is
 * left out, so `crm-lite.find` always runs in the CRM.
 */
export function combineHosts(modules: Connectors | null, external: External | null, moduleSlugs: readonly string[]): Connectors | null {
  if (!external) return modules;
  const slugs = new Set(moduleSlugs);
  const prefix = (name: string) => name.slice(0, name.indexOf('.'));
  const isModule = (name: string) => slugs.has(prefix(name));
  return {
    links: modules?.links ?? [],
    refresh() {
      modules?.refresh();
    },
    async catalogue(person) {
      const [own, ext] = await Promise.all([modules ? modules.catalogue(person) : { actions: [], problems: [] }, external.catalogue(person)]);
      const clash = ext.actions.filter((a) => isModule(a.name));
      return {
        actions: [...own.actions, ...ext.actions.filter((a) => !isModule(a.name))],
        problems: [...own.problems, ...ext.problems, ...clash.map((a) => msg(`${a.module_label}: its name ${prefix(a.name)} is a module's — left out`))],
      };
    },
    async tools(run, names) {
      const own = names.filter(isModule);
      const other = names.filter((n) => !isModule(n));
      const [a, b] = await Promise.all([modules && own.length ? modules.tools(run, own) : [], other.length ? external.tools(run, other) : []]);
      return [...a, ...b];
    },
    async call(run, name, args) {
      if (isModule(name)) {
        if (!modules) throw new Error(`No module answers ${name}`);
        return modules.call(run, name, args);
      }
      return external.call(run, name, args);
    },
    async execute(person, name, args, ref, once) {
      // The modules take writes with their own write tools (MCP plan M3); until then nothing here writes to them.
      if (isModule(name)) throw new Error(msg(`Writing to ${prefix(name)} is not available to agents yet`));
      return external.execute(person, name, args, ref, once);
    },
    async forget(executionId) {
      await modules?.forget(executionId);
    },
    async finish(run) {
      await external.finish(run);
    },
    async resume(run, name, pause) {
      // Only browsers pause, and those are connectors, never a module's actions.
      return external.resume(run, name, pause);
    },
  };
}
