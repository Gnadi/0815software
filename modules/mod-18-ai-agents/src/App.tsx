import { useState } from 'react';
import type { Agent, Me } from '../shared/types';
import { AccessProvider } from './access';
import { api } from './api';
import { AgentForm, type Draft as AgentDraft } from './components/AgentForm';
import { InterviewView } from './components/InterviewView';
import { CatalogueView, MyAgentsView } from './components/AgentsView';
import { AiApps } from './components/AiApps';
import { ChangeLog } from './components/ChangeLog';
import { StackApps } from './components/StackApps';
import { ConnectorsView } from './components/ConnectorsView';
import { LanguagePicker } from './components/LanguagePicker';
import { Login } from './components/Login';
import { ProposalDetailView, ProposalsView } from './components/ProposalsView';
import { ReportDetailView, ReportsView } from './components/ReportsView';
import { RunDetailView, RunsView } from './components/RunsView';
import { ScreenDetailView, ScreensView } from './components/ScreensView';
import { NotRunning, SignInAgain, useSession } from './session';
import { Draft } from './unsaved';
import { useView, type Screens } from './view';
import { t, verbatim } from './i18n';

type View =
  | { name: 'mine' }
  | { name: 'catalogue' }
  | { name: 'runs' }
  | { name: 'proposals' }
  | { name: 'reports' }
  | { name: 'ai' }
  | { name: 'changes' }
  | { name: 'connectors' }
  | { name: 'interview' }
  | { name: 'form'; agent: Agent | null; draft?: AgentDraft | null }
  | { name: 'run'; id: number }
  | { name: 'report'; id: number }
  | { name: 'proposal'; id: number }
  | { name: 'screens' }
  | { name: 'screen'; id: number };

/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<View> = {
  mine: [],
  catalogue: [],
  runs: [],
  proposals: [],
  reports: [],
  ai: [],
  changes: [],
  connectors: [],
  interview: [],
  form: null,
  run: ['id'],
  report: ['id'],
  proposal: ['id'],
  screens: [],
  screen: ['id'],
};

/** Back from signing in at a connector (PS-05 adds ?connector=…). */
function initialView(): View {
  return new URLSearchParams(window.location.search).has('connector') ? { name: 'connectors' } : { name: 'mine' };
}

/** Where a line of the change log leads: the collection in its route, and the screen of one record. */
const RECORDS: Record<string, (id: string) => View> = {
  proposals: (id) => ({ name: 'proposal', id: Number(id) }),
  reports: (id) => ({ name: 'report', id: Number(id) }),
  runs: (id) => ({ name: 'run', id: Number(id) }),
  screens: (id) => ({ name: 'screen', id: Number(id) }),
};

const NAV: { name: 'mine' | 'catalogue' | 'runs' | 'proposals' | 'screens' | 'reports' | 'connectors' | 'ai' | 'changes'; label: string; manage?: true }[] = [
  { name: 'mine', label: t('My agents') },
  { name: 'catalogue', label: t('Company agents') },
  { name: 'runs', label: t('Runs') },
  { name: 'proposals', label: t('Proposals') },
  { name: 'screens', label: t('Browser') },
  { name: 'reports', label: t('Reports') },
  { name: 'connectors', label: t('Connectors') },
  { name: 'ai', label: t('AI apps') },
  { name: 'changes', label: t('Change log'), manage: true },
];

const LEVEL: Record<Me['access'], string> = { view: t('VIEW'), edit: t('EDIT'), manage: t('MANAGE') };

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const { view, setView, go, restart } = useView<View>(SCREENS, initialView, { passing: ['form', 'interview'] });

  const session = useSession(async () => {
    const signedIn = await api.me();
    setMe(signedIn);
    return signedIn.username;
  }, restart);
  const { onAuthLost } = session;

  if (!session.running || !me) {
    return (
      <NotRunning session={session}>
        <Login onSuccess={session.start} />
      </NotRunning>
    );
  }

  const section = view.name === 'form' || view.name === 'interview' ? 'mine' : view.name === 'run' ? 'runs' : view.name === 'report' ? 'reports' : view.name === 'proposal' ? 'proposals' : view.name === 'screen' ? 'screens' : view.name;

  return (
    <AccessProvider level={me.access}>
      <div className="shell">
        <SignInAgain session={session}>
          <Login onSuccess={session.start} />
        </SignInAgain>
        <aside className="sidebar">
          <div className="sidebar__brand mono">
            <span className="sidebar__num">{verbatim('MOD-18')}</span>
            <span>{t('AI AGENTS')}</span>
          </div>
          <nav className="sidebar__nav">
            {NAV.filter((n) => !n.manage || me.access === 'manage').map((n) => (
              <button key={n.name} className={`sidebar__item mono${section === n.name ? ' is-active' : ''}`} onClick={() => go({ name: n.name } as View)}>
                {n.label}
              </button>
            ))}
          </nav>
          <div className="sidebar__foot mono">
            <span>
              {me.username} · {LEVEL[me.access]}
            </span>
            <LanguagePicker />
            <button className="sidebar__logout mono" onClick={() => void session.signOut(api.logout)}>
              {t('LOG OUT ↗')}
            </button>
          </div>
        </aside>
        <main className="main">
          {view.name === 'mine' && <MyAgentsView me={me.username} open={setView} onAuthLost={onAuthLost} />}
          {view.name === 'catalogue' && <CatalogueView me={me.username} onUsed={() => setView({ name: 'mine' })} onAuthLost={onAuthLost} />}
          {view.name === 'interview' && (
            <InterviewView onDraft={(draft) => setView({ name: 'form', agent: null, draft })} onSkip={() => setView({ name: 'form', agent: null })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'form' && (
            <Draft>
              <AgentForm
                agent={view.agent}
                draft={view.draft}
                onDone={(r) => setView(r.trialRunId ? { name: 'run', id: r.trialRunId } : { name: 'mine' })}
                onAuthLost={onAuthLost}
              />
            </Draft>
          )}
          {view.name === 'runs' && <RunsView open={(id) => setView({ name: 'run', id })} onAuthLost={onAuthLost} />}
          {view.name === 'run' && (
            <RunDetailView key={view.id} id={view.id} back={() => setView({ name: 'runs' })} openReport={(id) => setView({ name: 'report', id })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'proposals' && <ProposalsView open={(id) => setView({ name: 'proposal', id })} onAuthLost={onAuthLost} />}
          {view.name === 'proposal' && (
            <ProposalDetailView key={view.id} id={view.id} back={() => setView({ name: 'proposals' })} openRun={(id) => setView({ name: 'run', id })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'screens' && <ScreensView open={(id) => setView({ name: 'screen', id })} onAuthLost={onAuthLost} />}
          {view.name === 'screen' && (
            <ScreenDetailView key={view.id} id={view.id} back={() => setView({ name: 'screens' })} openRun={(id) => setView({ name: 'run', id })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'reports' && <ReportsView open={(id) => setView({ name: 'report', id })} onAuthLost={onAuthLost} />}
          {view.name === 'report' && <ReportDetailView key={view.id} id={view.id} me={me.username} back={() => setView({ name: 'reports' })} onAuthLost={onAuthLost} />}
          {view.name === 'connectors' && <ConnectorsView me={me.username} onAuthLost={onAuthLost} />}
          {view.name === 'changes' && <ChangeLog records={RECORDS} onOpen={setView} onAuthLost={onAuthLost} />}
          {view.name === 'ai' && (
            <>
              <StackApps onAuthLost={onAuthLost} />
              <AiApps onAuthLost={onAuthLost} />
            </>
          )}
        </main>
      </div>
    </AccessProvider>
  );
}
