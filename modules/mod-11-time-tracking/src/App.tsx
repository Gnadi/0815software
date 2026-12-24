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
import { Login } from './components/Login';
import { ProjectsView } from './components/ProjectsView';
import { SummaryView } from './components/SummaryView';
import { TimesheetsView } from './components/TimesheetsView';
import { AiApps } from './components/AiApps';
import { NotRunning, SignInAgain, useSession } from './session';
import { useView, type Screens } from './view';

export type View = 'my-area' | 'daily' | 'my-tasks' | 'absences' | 'expenses' | 'flex' | 'projects' | 'employees' | 'timesheets' | 'summary' | 'export' | 'ai';

/** `manage`: everyone's hours at once — the server refuses them below that (server/access.ts). */
const NAV: { view: View; label: string; manage?: true }[] = [
  { view: 'my-area', label: 'My Area' },
  { view: 'daily', label: 'Daily Entry' },
  { view: 'my-tasks', label: 'My Tasks' },
  { view: 'timesheets', label: 'Timesheets' },
  { view: 'absences', label: 'Absences' },
  { view: 'expenses', label: 'Expenses' },
  { view: 'flex', label: 'Flexitime' },
  { view: 'summary', label: 'Summary', manage: true },
  { view: 'export', label: 'Export', manage: true },
  { view: 'projects', label: 'Projects' },
  { view: 'employees', label: 'Employees' },
  { view: 'ai', label: 'AI apps' },
];

/** Every screen, and what its address carries (src/view.ts). */
const SCREENS = Object.fromEntries(NAV.map((n) => [n.view, []])) as unknown as Screens<{ name: View }>;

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
  const screen = useView<{ name: View }>(SCREENS, () => ({ name: navigator.onLine ? 'my-area' : 'expenses' }));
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
            <span className="sidebar__num">MOD-11</span>
            <span>TIME & EXPENSES</span>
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
            <span>0815SOFTWARE · MIT</span>
            <button
              className="sidebar__logout mono"
              onClick={() => {
                // A shared phone keeps nothing of the last person: captures waiting, the cached login.
                // After the server's word: without a network the person stays signed in, and what they captured stays theirs.
                void session.signOut(() => api.logout().then(() => wipeOffline().catch(() => undefined)));
              }}
            >
              LOG OUT ↗
            </button>
          </div>
        </aside>
        <main className="main">
          {view === 'my-area' && <MyAreaView onNavigate={setView} onAuthLost={onAuthLost} />}
          {view === 'daily' && <DailyEntryView ownEmployeeId={ownEmployeeId} onAuthLost={onAuthLost} />}
          {view === 'timesheets' && <TimesheetsView ownEmployeeId={ownEmployeeId} onAuthLost={onAuthLost} />}
          {view === 'absences' && <AbsencesView ownEmployeeId={ownEmployeeId} onAuthLost={onAuthLost} />}
          {view === 'expenses' && <ExpensesView username={username} ownEmployeeId={ownEmployeeId} onAuthLost={onAuthLost} />}
          {view === 'my-tasks' && <MyTasksView onAuthLost={onAuthLost} />}
          {view === 'flex' && <FlexView ownEmployeeId={ownEmployeeId} onAuthLost={onAuthLost} />}
          {view === 'summary' && <SummaryView onAuthLost={onAuthLost} />}
          {view === 'export' && <ExportView onAuthLost={onAuthLost} />}
          {view === 'projects' && <ProjectsView onAuthLost={onAuthLost} />}
          {view === 'employees' && <EmployeesView onAuthLost={onAuthLost} />}
          {view === 'ai' && <AiApps onAuthLost={onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}
