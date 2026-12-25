import { useState } from 'react';
import { AccessProvider, type AccessLevel } from './access';
import type { AppConfig } from '../shared/types';
import { api } from './api';
import { ApplicationDetail } from './components/ApplicationDetail';
import { ApplicationsView } from './components/ApplicationsView';
import { DeadlinesDashboard } from './components/DeadlinesDashboard';
import { LanguagePicker } from './components/LanguagePicker';
import { t, verbatim } from './i18n';
import { Login } from './components/Login';
import { PortfolioView } from './components/PortfolioView';
import { ProgramDetail } from './components/ProgramDetail';
import { ProgramsView } from './components/ProgramsView';
import { AiApps } from './components/AiApps';
import { ChangeLog } from './components/ChangeLog';
import { NotRunning, SignInAgain, useSession } from './session';
import { useView, type Screens } from './view';

type View =
  | { name: 'deadlines' }
  | { name: 'programs' }
  | { name: 'program'; id: number }
  | { name: 'applications'; status?: string }
  | { name: 'application'; id: number }
  | { name: 'portfolio' }
  | { name: 'ai' }
  | { name: 'changes' };

const NAV: { view: View; label: string; active: View['name']; manage?: true }[] = [
  { view: { name: 'deadlines' }, label: t('Deadlines'), active: 'deadlines' },
  { view: { name: 'programs' }, label: t('Programs'), active: 'programs' },
  { view: { name: 'applications' }, label: t('Applications'), active: 'applications' },
  { view: { name: 'portfolio' }, label: t('Portfolio'), active: 'portfolio' },
  { view: { name: 'ai' }, label: t('AI apps'), active: 'ai' },
  { view: { name: 'changes' }, label: t('Change log'), active: 'changes', manage: true },
];

/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<View> = {
  deadlines: [],
  programs: [],
  program: ['id'],
  applications: ['status?'],
  application: ['id'],
  portfolio: [],
  ai: [],
  changes: [],
};

/** Where a line of the change log leads: the collection in its route, and the screen of one record. */
const RECORDS: Record<string, (id: string) => View> = {
  applications: (id) => ({ name: 'application', id: Number(id) }),
  programs: (id) => ({ name: 'program', id: Number(id) }),
};

export function App() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [access, setAccess] = useState<AccessLevel>('view');
  const { view, setView, go, restart } = useView<View>(SCREENS, { name: 'deadlines' });

  const session = useSession(async () => {
    // /api/config doubles as the session probe and is the ONE source of
    // the workflow + categories for the whole console.
    setConfig(await api.config());
    const me = await api.me();
    setAccess(me.access);
    return me.admin;
  }, restart);
  const { onAuthLost } = session;

  if (!session.running || !config) {
    return (
      <NotRunning session={session}>
        <Login onSuccess={session.start} />
      </NotRunning>
    );
  }

  const activeNav: View['name'] =
    view.name === 'program' ? 'programs' : view.name === 'application' ? 'applications' : view.name;

  return (
    <AccessProvider level={access}>
      <div className="shell">
        <SignInAgain session={session}>
          <Login onSuccess={session.start} />
        </SignInAgain>
        <aside className="sidebar">
          <div className="sidebar__brand mono">
            <span className="sidebar__num">{verbatim('MOD-14')}</span>
            <span>{t('SUBSIDIES & FUNDS')}</span>
          </div>
          <nav className="sidebar__nav">
            {NAV.filter((n) => !n.manage || access === 'manage').map(({ view: target, label, active }) => (
              <button
                key={active}
                className={`sidebar__item mono ${active === activeNav ? 'is-active' : ''}`}
                onClick={() => go(target)}
              >
                {label}
              </button>
            ))}
          </nav>
          <div className="sidebar__foot mono">
            <span>{t('SIGNED IN · {admin}', { admin: config.admin.toUpperCase() })}</span>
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
          {view.name === 'deadlines' && (
            <DeadlinesDashboard
              config={config}
              onAuthLost={onAuthLost}
              onOpenApplication={(id) => setView({ name: 'application', id })}
            />
          )}
          {view.name === 'programs' && (
            <ProgramsView config={config} onOpen={(id) => setView({ name: 'program', id })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'program' && (
            <ProgramDetail
              programId={view.id}
              onBack={() => setView({ name: 'programs' })}
              onOpenApplication={(id) => setView({ name: 'application', id })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'applications' && (
            <ApplicationsView initialStatus={view.status} config={config} onOpen={(id) => setView({ name: 'application', id })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'application' && (
            <ApplicationDetail
              applicationId={view.id}
              onBack={() => setView({ name: 'applications' })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'portfolio' && <PortfolioView config={config} onAuthLost={onAuthLost} />}
          {view.name === 'ai' && <AiApps onAuthLost={onAuthLost} />}
          {view.name === 'changes' && <ChangeLog records={RECORDS} onOpen={setView} onAuthLost={onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}
