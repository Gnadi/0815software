import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { hardeningFromEnv } from './hardening.js';
import { assertProductionConfig, demoDataFromEnv } from './guard.js';
import { languageFromEnv, speakAtHome } from './language.js';
import { buildPlatform } from './platform.js';
import { buildLoginVerifier, buildSessionCheck, loginModeOf } from './sso.js';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { stopCleanly } from './shutdown.js';
import { seed } from './seed.js';
import { buildPeople } from './people.js';
import { startWatch } from './watch.js';
import { watchModule } from './inbox-rules.js';
import { MODULE_SLUG } from './access.js';
import { demoGateway, ps04Gateway } from './ai.js';
import { recoverProposals } from './proposals.js';
import { createRunner, purgeOldRuns } from './runs.js';
import { PERSON_LEFT, syncSubscriptions } from './events.js';
import { createConnectors } from './connectors.js';
import { BrowserClient, IdentityClient, IntegrationClient, WorkflowClient } from '@0815software/platform-clients';
import { combineHosts, createExternal } from './external.js';
import { keepRunFiles } from './run-files.js';
import { executionFile, executionFiles } from './execution-files.js';
import { MODULE_SLUGS } from './config.js';

const config = configFromEnv();
assertProductionConfig([
  { name: 'SESSION_SECRET', value: config.auth.secret },
  { name: 'ADMIN_PASSWORD', value: config.auth.password },
  { name: 'PLATFORM_SERVICE_TOKEN', value: config.platform.serviceToken },
  { name: 'PEER_TOKEN', value: config.peerToken },
]);
// Mails, documents and notifications are written in this language (server/language.ts).
await speakAtHome(languageFromEnv());
const db = openDb(config.databasePath);

// First start on an empty database: load the example data so the app is
// usable immediately. A database with existing data is never touched.
// Not in production, unless DEMO_DATA=true (server/guard.ts).
if (demoDataFromEnv()) seed(db, config.auth.username);

// When running the compiled server (dist/server/server/index.js), the built
// client lives at dist/client. In dev (tsx) it usually doesn't exist yet —
// then only the API is served and the UI comes from `npm run dev:web`.
const here = dirname(fileURLToPath(import.meta.url));
const candidates = [resolve(here, '../../client'), resolve(here, '../../dist/client')];
const staticDir = candidates.find((dir) => existsSync(resolve(dir, 'index.html')));

// PS-04 when configured; the demo model only without it (server/ai.ts).
const gateway = config.aiUrl ? ps04Gateway(config.aiUrl, config.platform.serviceToken, config.aiTimeoutSeconds) : demoGateway;
const checkSession = buildSessionCheck(config.sso, config.platform.serviceToken);
// The 0815 modules as actions: only with PS-01, which delegates the person's
// reading to a run (server/connectors.ts), and the modules' URLs.
const identityUrl = config.sso.identityUrl;
const identityOrg = config.sso.identityOrg;
const connectors =
  identityUrl && identityOrg && config.platform.serviceToken && config.modules.length > 0
    ? createConnectors({
        db,
        modules: config.modules,
        secret: config.auth.secret,
        delegator: (() => {
          const identity = new IdentityClient({ baseUrl: identityUrl, serviceToken: config.platform.serviceToken, timeoutMs: 10_000 });
          return {
            issue: async (input) => {
              const { delegation, token } = await identity.issueDelegation({ org_slug: identityOrg, ...input });
              return { id: delegation.id, token };
            },
            revoke: async (id) => {
              await identity.revokeDelegation(id);
            },
          };
        })(),
      })
    : null;
if (!connectors && config.modules.length > 0) console.warn('[mod-18] module URLs set but no PS-01 (IDENTITY_URL, IDENTITY_ORG, PLATFORM_SERVICE_TOKEN) — agents get no actions');
// Notifications to people and the clock checks behind them
// (server/inbox-rules.ts) — only with PS-03 wired; otherwise nothing runs.
const people = buildPeople({
  module: MODULE_SLUG,
  notificationUrl: config.platform.notificationUrl,
  identityUrl: config.sso.identityUrl,
  identityOrg: config.sso.identityOrg,
  serviceToken: config.platform.serviceToken,
});
startWatch(db, people, watchModule);

// Connectors outside the stack, approved in PS-05 (server/external.ts).
const integration = config.integrationUrl ? new IntegrationClient({ baseUrl: config.integrationUrl, serviceToken: config.platform.serviceToken, timeoutMs: 60_000 }) : null;
const external = integration
  ? createExternal(integration, {
      // The person's files for this agent, to upload after their yes (server/execution-files.ts).
      uploadable: (run) => executionFiles(db, run.executionId),
      uploadFile: (run, id) => executionFile(db, run.executionId, id),
      // Downloads after the person's yes become the report's attachments (server/run-files.ts).
      keepFiles: (run, files) => {
        const { refused } = keepRunFiles(db, run.runId, files, new Date().toISOString());
        for (const r of refused) console.warn(`[mod-18] run ${run.runId}: a download was not kept (${r.reason})`);
      },
      // The browser waits for its person: told at once — a run is held up,
      // and a sign-in or a yes cannot wait for the evening digest.
      onBrowserWait: (run, wait) =>
        people.notify({
          kind: 'browser-waiting',
          category: 'approvals',
          urgency: 'now',
          recipients: [run.person],
          // Lock-screen safe: the page can name a customer.
          title: wait.reason === 'confirm' ? 'Your agent asks for a yes' : 'Your agent’s browser needs you',
          detail: wait.text,
          href: `/#screen?id=${wait.session}`,
          key: `browser-${wait.session}-${wait.wait}`,
        }),
    })
  : null;
// PS-13's live view (server/screens.ts): only ever the signed-in person's own browser.
const screens = config.browserUrl ? new BrowserClient({ baseUrl: config.browserUrl, serviceToken: config.platform.serviceToken, timeoutMs: 15_000 }) : null;
const runner = createRunner({ db, gateway, check: checkSession, maxParallel: config.maxParallelRuns, tools: combineHosts(connectors, external, MODULE_SLUGS) ?? undefined });

// The stack's one MCP address (server/stack.ts): PS-01 vouches for the AI
// app's token and delegates the person's reading; this module's own tools
// are reached over loopback like any other module's.
const identityForStack = identityUrl && identityOrg && config.platform.serviceToken ? new IdentityClient({ baseUrl: identityUrl, serviceToken: config.platform.serviceToken, timeoutMs: 10_000 }) : null;
const resource = config.mcpPublicUrl ?? null;
const stack = {
  modules: identityForStack ? [...config.modules, { slug: MODULE_SLUG, label: 'KI-Agenten', url: `http://127.0.0.1:${config.port}` }] : config.modules,
  publicUrl: resource,
  authorizationServer: identityForStack ? (config.identityPublicUrl ?? identityUrl!) : null,
  org: identityOrg ?? null,
  verify: identityForStack && resource ? (token: string) => identityForStack.verifyAccessToken(token, resource) : null,
  grants: identityForStack
    ? {
        list: async (email?: string) => (await identityForStack.listGrants({ org_slug: identityOrg!, email, resource: resource ?? undefined })).grants,
        revoke: async (id: string, email: string | undefined, by: string) => {
          await identityForStack.revokeGrant(id, { org_slug: identityOrg!, email, by });
        },
      }
    : null,
  delegator: identityForStack
    ? {
        issue: async (input: { email: string; modules: string[]; label: string }) => {
          const { delegation, token } = await identityForStack.issueDelegation({ org_slug: identityOrg!, ...input });
          return { id: delegation.id, token };
        },
        revoke: async (id: string) => {
          await identityForStack.revokeDelegation(id);
        },
      }
    : null,
  secret: config.auth.secret,
  peerToken: config.peerToken,
};
if (config.mcpPublicUrl && !identityForStack) console.warn('[mod-18] MCP_PUBLIC_URL set but no PS-01 (IDENTITY_URL, IDENTITY_ORG, PLATFORM_SERVICE_TOKEN) — the stack address stays off');

// Agents started by an event (server/events.ts): PS-02 delivers to our own
// /hooks/ps-02, for the types the executions wait for — kept in step on the tick.
const workflow =
  config.workflowUrl && config.workflowCallbackUrl ? new WorkflowClient({ baseUrl: config.workflowUrl, serviceToken: config.platform.serviceToken, timeoutMs: 10_000 }) : null;
if (config.workflowUrl && !config.workflowCallbackUrl) console.warn('[mod-18] WORKFLOW_URL set but no WORKFLOW_CALLBACK_URL — agents are not started by events');

const app = createApp({ events: workflow !== null, db, gateway, runner, connectors, external, connectorApi: integration, screens, stack, hardening: hardeningFromEnv(), auth: config.auth, staticDir, platform: buildPlatform(config.platform), verifyLogin: buildLoginVerifier(config.sso, config.platform.serviceToken), checkSession, loginMode: loginModeOf(config.sso), serviceToken: config.peerCallers, shellOrigins: config.shellOrigins, mcpAllowed: config.mcpAllowed });




// The clock: queue what is due (a missed slot once, never a backlog), then
// run it. The retention purge needs no more than an hourly look.
let lastPurge = 0;
const tick = () => {
  runner.tick().catch((err) => console.warn('[mod-18] tick failed:', err));
  // With PS-05, also hear who left: their remembered browser sign-ins go at once.
  if (workflow) syncSubscriptions(db, workflow, config.workflowCallbackUrl!, integration ? [PERSON_LEFT] : []).catch((err) => console.warn('[mod-18] event subscriptions not in step:', (err as Error).message));
  if (Date.now() - lastPurge < 3_600_000) return;
  lastPurge = Date.now();
  try {
    purgeOldRuns(db, config.retentionDays);
  } catch (err) {
    console.warn('[mod-18] retention purge failed:', err);
  }
};
const interrupted = recoverProposals(db);
if (interrupted > 0) console.warn(`[mod-18] ${interrupted} approved proposal(s) were interrupted — their persons must check whether they were carried out`);
// What was running when the last process stopped will never end by itself.
runner
  .recover()
  .catch((err) => console.error('[mod-18] interrupted runs could not be ended:', err))
  .then(tick);
setInterval(tick, config.tickSeconds * 1000).unref();
if (!config.aiUrl) console.warn('[mod-18] AI_URL not set — agents run on the demo model only');

const server = app.listen(config.port, () => {
  console.log(`[mod-18] ai agents API on http://localhost:${config.port}`);
  if (staticDir) console.log(`[mod-18] serving client from ${staticDir}`);
  if (config.auth.password === 'admin') {
    console.warn('[mod-18] WARNING: using default credentials (admin/admin) — set ADMIN_USERNAME/ADMIN_PASSWORD');
  }
});
stopCleanly(server, db);
