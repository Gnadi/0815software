import { useState } from 'react';
import { AccessProvider, type AccessLevel } from './access';
import { CannedView } from './components/CannedView';
import { SettingsView } from './components/SettingsView';
import type { Agent, AppConfig } from '../shared/types';
import { api } from './api';
import { AgentsView } from './components/AgentsView';
import { Dashboard } from './components/Dashboard';
import { LanguagePicker } from './components/LanguagePicker';
import { t, verbatim } from './i18n';
import { Login } from './components/Login';
import { PublicStatus } from './components/PublicStatus';
import { PublicSubmit } from './components/PublicSubmit';
import { Queue } from './components/Queue';
import { SlaPolicyView } from './components/SlaPolicyView';
import { TicketDetail } from './components/TicketDetail';
import { AiApps } from './components/AiApps';
import { ChangeLog } from './components/ChangeLog';
import { NotRunning, SignInAgain, useSession } from './session';
import { useView, type Screens } from './view';

type AgentView =
  | { name: 'queue'; status?: string }
  | { name: 'ticket'; ref: string }
  | { name: 'dashboard' }
  | { name: 'agents' }
  | { name: 'policy' }
  | { name: 'canned' }
  | { name: 'settings' }
  | { name: 'ai' }
  | { name: 'changes' };

const NAV: { view: AgentView; label: string; manage?: boolean }[] = [
  { view: { name: 'queue' }, label: t('Queue') },
  { view: { name: 'dashboard' }, label: t('Dashboard') },
  { view: { name: 'agents' }, label: t('Agents') },
  { view: { name: 'policy' }, label: t('SLA Policy') },
  { view: { name: 'canned' }, label: t('Canned Responses') },
  { view: { name: 'settings' }, label: t('Settings'), manage: true },
  { view: { name: 'ai' }, label: t('AI apps') },
  { view: { name: 'changes' }, label: t('Change log'), manage: true },
];

/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<AgentView> = {
  queue: ['status?'],
  ticket: ['ref'],
  dashboard: [],
  agents: [],
  policy: [],
  canned: [],
  settings: [],
  ai: [],
  changes: [],
};

/** Where a line of the change log leads: the collection in its route, and the screen of one record. */
const RECORDS: Record<string, (id: string) => AgentView> = {
  tickets: (ref) => ({ name: 'ticket', ref }),
};

/** The authenticated agent console (login gate → shell). */
function AgentConsole() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [access, setAccess] = useState<AccessLevel>('view');
  const { view, setView, go, restart } = useView<AgentView>(SCREENS, { name: 'queue' }, { base: '/agent' });

  const session = useSession(async () => {
    // /api/config doubles as the session probe and is the ONE source of
    // the workflow + SLA policy for the whole console.
    const [cfg, ag] = await Promise.all([api.config(), api.agents()]);
    setConfig(cfg);
    setAgents(ag.agents);
    const me = await api.me();
    setAccess(me.access);
    return me.agent;
  }, restart);
  const { onAuthLost } = session;

  if (!session.running || !config) {
    return (
      <NotRunning session={session}>
        <Login onSuccess={session.start} />
      </NotRunning>
    );
  }

  const activeNav = view.name === 'ticket' ? 'queue' : view.name;

  return (
    <AccessProvider level={access}>
      <div className="shell">
        <SignInAgain session={session}>
          <Login onSuccess={session.start} />
        </SignInAgain>
        <aside className="sidebar">
          <div className="sidebar__brand mono">
            <span className="sidebar__num">{verbatim('MOD-12')}</span>
            <span>{t('SUPPORT TICKETS')}</span>
          </div>
          <nav className="sidebar__nav">
            {NAV.filter((n) => !n.manage || access === 'manage').map(({ view: target, label }) => (
              <button
                key={target.name}
                className={`sidebar__item mono ${target.name === activeNav ? 'is-active' : ''}`}
                onClick={() => go(target)}
              >
                {label}
              </button>
            ))}
          </nav>
          <div className="sidebar__foot mono">
            <span>{t('SIGNED IN · {agent}', { agent: config.agent.toUpperCase() })}</span>
            <span>{verbatim('0815SOFTWARE · AGPL-3.0')}</span>
            <LanguagePicker />
            <button
              className="sidebar__logout mono"
              onClick={() => {
                void session.signOut(api.logout);
              }}
            >
              {t('LOG OUT ↗')}
            </button>
          </div>
        </aside>
        <main className="main">
          {view.name === 'queue' && (
            <Queue initialStatus={view.status} agents={agents} onOpen={(ref) => setView({ name: 'ticket', ref })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'ticket' && (
            <TicketDetail
              ticketRef={view.ref}
              config={config}
              agents={agents}
              onBack={() => setView({ name: 'queue' })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'dashboard' && <Dashboard config={config} onAuthLost={onAuthLost} />}
          {view.name === 'agents' && <AgentsView agents={agents} onChanged={session.start} onAuthLost={onAuthLost} />}
          {view.name === 'policy' && <SlaPolicyView config={config} onSaved={session.start} onAuthLost={onAuthLost} />}
          {view.name === 'canned' && <CannedView onAuthLost={onAuthLost} />}
          {view.name === 'settings' && <SettingsView onAuthLost={onAuthLost} />}
          {view.name === 'ai' && <AiApps onAuthLost={onAuthLost} />}
          {view.name === 'changes' && <ChangeLog records={RECORDS} onOpen={setView} onAuthLost={onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}

/**
 * Top-level router. Two public faces (submit form, status page) live at
 * dedicated paths and need no login; everything under /agent is the
 * authenticated console. Path-based, no router dependency — the server
 * serves index.html for every non-API GET.
 */
export function App() {
  const path = window.location.pathname;

  if (path.startsWith('/ticket/')) {
    const ticketRef = decodeURIComponent(path.slice('/ticket/'.length));
    const token = new URLSearchParams(window.location.search).get('token') ?? '';
    return <PublicStatus ticketRef={ticketRef} token={token} />;
  }
  if (path === '/agent' || path.startsWith('/agent/')) {
    return <AgentConsole />;
  }
  return <PublicSubmit />;
}
