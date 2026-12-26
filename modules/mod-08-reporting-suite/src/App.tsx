import { useState } from 'react';
import { AccessProvider, type AccessLevel } from './access';
import { api } from './api';
import { LanguagePicker } from './components/LanguagePicker';
import { t, verbatim } from './i18n';
import { Login } from './components/Login';
import { ReportsView } from './components/ReportsView';
import { ReportEditor } from './components/ReportEditor';
import { ReportWorkspace } from './components/ReportWorkspace';
import { ChartsView } from './components/ChartsView';
import { SchedulesView } from './components/SchedulesView';
import { SettingsView } from './components/SettingsView';
import { AiApps } from './components/AiApps';
import { ChangeLog } from './components/ChangeLog';
import { NotRunning, SignInAgain, useSession } from './session';
import { Draft } from './unsaved';
import { useView, type Screens } from './view';

export type View =
  | { name: 'reports' }
  | { name: 'report'; id: number }
  | { name: 'report-editor'; id: number | null }
  | { name: 'charts' }
  | { name: 'schedules' }
  | { name: 'settings' }
  | { name: 'ai' }
  | { name: 'changes' };

const NAV: { view: View; label: string; manage?: true }[] = [
  { view: { name: 'reports' }, label: t('Reports') },
  { view: { name: 'charts' }, label: t('Charts') },
  { view: { name: 'schedules' }, label: t('Schedules') },
  { view: { name: 'settings' }, label: t('Settings') },
  { view: { name: 'ai' }, label: t('AI apps') },
  { view: { name: 'changes' }, label: t('Change log'), manage: true },
];

/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<View> = {
  reports: [],
  report: ['id'],
  'report-editor': ['id'],
  charts: [],
  schedules: [],
  settings: [],
  ai: [],
  changes: [],
};

/** Where a line of the change log leads: the collection in its route, and the screen of one record. */
const RECORDS: Record<string, (id: string) => View> = {
  reports: (id) => ({ name: 'report', id: Number(id) }),
};

export function App() {
  const [access, setAccess] = useState<AccessLevel>('view');
  const { view, setView, go, restart } = useView<View>(SCREENS, { name: 'reports' }, { passing: ['report-editor'] });

  const session = useSession(async () => {
    const me = await api.me();
    setAccess(me.access);
    return me.username;
  }, restart);
  const { onAuthLost } = session;

  if (!session.running) {
    return (
      <NotRunning session={session}>
        <Login onSuccess={session.start} />
      </NotRunning>
    );
  }

  const activeNav =
    view.name === 'report' || view.name === 'report-editor' ? 'reports' : view.name;

  return (
    <AccessProvider level={access}>
      <div className="shell">
        <SignInAgain session={session}>
          <Login onSuccess={session.start} />
        </SignInAgain>
        <aside className="sidebar">
          <div className="sidebar__brand mono">
            <span className="sidebar__num">{verbatim('MOD-08')}</span>
            <span>{t('REPORTING SUITE')}</span>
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
          {view.name === 'reports' && (
            <ReportsView
              onOpen={(id) => setView({ name: 'report', id })}
              onNew={() => setView({ name: 'report-editor', id: null })}
              onEdit={(id) => setView({ name: 'report-editor', id })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'report' && (
            <ReportWorkspace
              id={view.id}
              onBack={() => setView({ name: 'reports' })}
              onEdit={(id) => setView({ name: 'report-editor', id })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'report-editor' && (
            <Draft>
              <ReportEditor
                id={view.id}
                onDone={(id) => setView(id === null ? { name: 'reports' } : { name: 'report', id })}
                onAuthLost={onAuthLost}
              />
            </Draft>
          )}
          {view.name === 'charts' && <ChartsView onAuthLost={onAuthLost} />}
          {view.name === 'schedules' && <SchedulesView onAuthLost={onAuthLost} />}
          {view.name === 'settings' && <SettingsView onAuthLost={onAuthLost} />}
          {view.name === 'ai' && <AiApps onAuthLost={onAuthLost} />}
          {view.name === 'changes' && <ChangeLog records={RECORDS} onOpen={setView} onAuthLost={onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}
