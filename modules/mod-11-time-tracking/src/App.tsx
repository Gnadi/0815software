import { useCallback, useState } from 'react';
import { AccessProvider, type AccessLevel } from './access';
import { api } from './api';
import { AbsencesView } from './components/AbsencesView';
import { DailyEntryView } from './components/DailyEntryView';
import { EmployeesView } from './components/EmployeesView';
import { MyTasksView } from './components/MyTasksView';
import { MyAreaView } from './components/MyAreaView';
import { FlexView } from './components/FlexView';
import { ExportView } from './components/ExportView';
import { ExpensesView } from './components/ExpensesView';
import { wipeOffline } from './pwa/outbox';
import { LanguagePicker } from './components/LanguagePicker';
import { t, verbatim } from './i18n';
import { Login } from './components/Login';
import { ProjectsView } from './components/ProjectsView';
import { SummaryView } from './components/SummaryView';
import { TimesheetsView } from './components/TimesheetsView';
import { AiApps } from './components/AiApps';
import { ChangeLog } from './components/ChangeLog';
import { NotRunning, SignInAgain, useSession } from './session';
import { useView, type Screens } from './view';

export type View = 'my-area' | 'daily' | 'my-tasks' | 'absences' | 'expenses' | 'flex' | 'projects' | 'employees' | 'timesheets' | 'summary' | 'export' | 'ai' | 'changes';

/** The open screen and, from a link to one record, what to show on it first. */
type Screen = { name: View; employee?: number; week?: string; year?: number; tab?: string; claim?: number };

/** `manage`: everyone's hours at once — the server refuses them below that (server/access.ts). */
const NAV: { view: View; label: string; manage?: true }[] = [
  { view: 'my-area', label: t('My Area') },
  { view: 'daily', label: t('Daily Entry') },
  { view: 'my-tasks', label: t('My Tasks') },
  { view: 'timesheets', label: t('Timesheets') },
  { view: 'absences', label: t('Absences') },
  { view: 'expenses', label: t('Expenses') },
  { view: 'flex', label: t('Flexitime') },
  { view: 'summary', label: t('Summary'), manage: true },
  { view: 'export', label: t('Export'), manage: true },
  { view: 'projects', label: t('Projects') },
  { view: 'employees', label: t('Employees') },
  { view: 'ai', label: t('AI apps') },
  { view: 'changes', label: t('Change log'), manage: true },
];

/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<Screen> = {
  'my-area': [],
  daily: [],
  'my-tasks': [],
  timesheets: ['employee?', 'week?'],
  absences: ['employee?', 'year?'],
  expenses: ['tab?', 'claim?'],
  flex: [],
  summary: [],
  export: [],
  projects: [],
  employees: [],
  ai: [],
  changes: [],
};

/** Where a line of the change log leads: the collection in its route, and the screen of one record. */
const RECORDS: Record<string, (id: string) => Screen> = {
  'expenses/claims': (id) => ({ name: 'expenses', tab: 'office', claim: Number(id) }),
};

const ME_KEY = 'mod11.me';

function readCachedMe(): { username: string; access: AccessLevel; employee_id: number | null } | null {
  try {
    const raw = localStorage.getItem(ME_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function App() {
  const [access, setAccess] = useState<AccessLevel>('view');
  const [ownEmployeeId, setOwnEmployeeId] = useState<number | null>(null);
  const [username, setUsername] = useState('');
  // Opened from the installed app without a connection: straight to capturing.
  const screen = useView<Screen>(SCREENS, () => ({ name: navigator.onLine ? 'my-area' : 'expenses' }));
  const { setView: openScreen } = screen;
  const view = screen.view.name;
  const setView = useCallback((name: View) => openScreen({ name }), [openScreen]);

  const session = useSession(async () => {
    try {
      const me = await api.me();
      setAccess(me.access);
      setOwnEmployeeId(me.employee_id);
      setUsername(me.username);
      // Who was signed in, for opening the app offline. Removed on sign-out.
      localStorage.setItem(ME_KEY, JSON.stringify(me));
      return me.username;
    } catch (err) {
      // No connection: the last signed-in person may capture; the server checks the session when it is back.
      const cached = readCachedMe();
      if (!(err instanceof TypeError && cached)) throw err;
      setAccess(cached.access);
      setOwnEmployeeId(cached.employee_id);
      setUsername(cached.username);
      setView('expenses');
      return cached.username;
    }
  }, screen.restart);
  const { onAuthLost } = session;

  if (!session.running) {
    return (
      <NotRunning session={session}>
        <Login onSuccess={session.start} />
      </NotRunning>
    );
  }

  return (
    <AccessProvider level={access}>
      <div className="shell">
        <SignInAgain session={session}>
          <Login onSuccess={session.start} />
        </SignInAgain>
        <aside className="sidebar">
          <div className="sidebar__brand mono">
            <span className="sidebar__num">{verbatim('MOD-11')}</span>
            <span>{t('TIME & EXPENSES')}</span>
          </div>
          <nav className="sidebar__nav">
            {NAV.filter((n) => !n.manage || access === 'manage').map(({ view: target, label }) => (
              <button
                key={target}
                className={`sidebar__item mono ${target === view ? 'is-active' : ''}`}
                onClick={() => screen.go({ name: target })}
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
                // A shared phone keeps nothing of the last person: captures waiting, the cached login.
                // After the server's word: without a network the person stays signed in, and what they captured stays theirs.
                void session.signOut(() => api.logout().then(() => wipeOffline().catch(() => undefined)));
              }}
            >
              {t('LOG OUT ↗')}
            </button>
          </div>
        </aside>
        <main className="main">
          {view === 'my-area' && <MyAreaView onNavigate={setView} onAuthLost={onAuthLost} />}
          {view === 'daily' && <DailyEntryView ownEmployeeId={ownEmployeeId} onAuthLost={onAuthLost} />}
          {view === 'timesheets' && <TimesheetsView link={screen.view} ownEmployeeId={ownEmployeeId} onAuthLost={onAuthLost} />}
          {view === 'absences' && <AbsencesView link={screen.view} ownEmployeeId={ownEmployeeId} onAuthLost={onAuthLost} />}
          {view === 'expenses' && <ExpensesView link={screen.view} username={username} ownEmployeeId={ownEmployeeId} onAuthLost={onAuthLost} />}
          {view === 'my-tasks' && <MyTasksView onAuthLost={onAuthLost} />}
          {view === 'flex' && <FlexView ownEmployeeId={ownEmployeeId} onAuthLost={onAuthLost} />}
          {view === 'summary' && <SummaryView onAuthLost={onAuthLost} />}
          {view === 'export' && <ExportView onAuthLost={onAuthLost} />}
          {view === 'projects' && <ProjectsView onAuthLost={onAuthLost} />}
          {view === 'employees' && <EmployeesView onAuthLost={onAuthLost} />}
          {view === 'ai' && <AiApps onAuthLost={onAuthLost} />}
          {view === 'changes' && <ChangeLog records={RECORDS} onOpen={openScreen} onAuthLost={onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}
