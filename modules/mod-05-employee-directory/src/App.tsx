import { useState } from 'react';
import { AccessProvider, type AccessLevel } from './access';
import { api } from './api';
import { DepartmentsView } from './components/DepartmentsView';
import { DirectoryView } from './components/DirectoryView';
import { EmployeeDetailView } from './components/EmployeeDetail';
import { LanguagePicker } from './components/LanguagePicker';
import { t, verbatim } from './i18n';
import { Login } from './components/Login';
import { OnboardingView } from './components/OnboardingView';
import { OrgChartView } from './components/OrgChartView';
import { MyProfileView } from './components/MyProfileView';
import { ProfileRequestsView } from './components/ProfileRequestsView';
import { AiApps } from './components/AiApps';
import { ChangeLog } from './components/ChangeLog';
import { NotRunning, SignInAgain, useSession } from './session';
import { useView, type Screens } from './view';

export type View =
  | { name: 'directory' }
  | { name: 'employee'; id: number }
  | { name: 'orgchart' }
  | { name: 'departments' }
  | { name: 'onboarding' }
  | { name: 'profile' }
  | { name: 'requests' }
  | { name: 'ai' }
  | { name: 'changes' };

/** `level`: the nav item shows from that level on — the server refuses below it anyway. */
const NAV: { view: View; label: string; level?: AccessLevel }[] = [
  { view: { name: 'profile' }, label: t('My Profile') },
  { view: { name: 'directory' }, label: t('Directory') },
  { view: { name: 'orgchart' }, label: t('Org Chart') },
  { view: { name: 'departments' }, label: t('Departments') },
  { view: { name: 'onboarding' }, label: t('Onboarding') },
  { view: { name: 'requests' }, label: t('Change Requests'), level: 'edit' },
  { view: { name: 'ai' }, label: t('AI apps') },
  { view: { name: 'changes' }, label: t('Change log'), level: 'manage' },
];
const RANK: Record<AccessLevel, number> = { view: 0, edit: 1, manage: 2 };

/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<View> = {
  directory: [],
  employee: ['id'],
  orgchart: [],
  departments: [],
  onboarding: [],
  profile: [],
  requests: [],
  ai: [],
  changes: [],
};

/** Where a line of the change log leads: the collection in its route, and the screen of one record. */
const RECORDS: Record<string, (id: string) => View> = {
  employees: (id) => ({ name: 'employee', id: Number(id) }),
};

export function App() {
  const [access, setAccess] = useState<AccessLevel>('view');
  const [ownEmployeeId, setOwnEmployeeId] = useState<number | null>(null);
  const { view, setView, go, restart } = useView<View>(SCREENS, { name: 'directory' });

  const session = useSession(async () => {
    const me = await api.me();
    setAccess(me.access);
    setOwnEmployeeId(me.employee_id);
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

  const activeNav = view.name === 'employee' ? 'directory' : view.name;
  const openEmployee = (id: number) => setView({ name: 'employee', id });

  return (
    <AccessProvider level={access}>
      <div className="shell">
        <SignInAgain session={session}>
          <Login onSuccess={session.start} />
        </SignInAgain>
        <aside className="sidebar">
          <div className="sidebar__brand mono">
            <span className="sidebar__num">{verbatim('MOD-05')}</span>
            <span>{t('EMPLOYEE DIRECTORY')}</span>
          </div>
          <nav className="sidebar__nav">
            {NAV.filter((n) => RANK[access] >= RANK[n.level ?? 'view']).map(({ view: target, label }) => (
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
          {view.name === 'directory' && <DirectoryView onOpen={openEmployee} onAuthLost={onAuthLost} />}
          {view.name === 'employee' && (
            <EmployeeDetailView
              id={view.id}
              onBack={() => setView({ name: 'directory' })}
              onOpen={openEmployee}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'orgchart' && <OrgChartView onOpen={openEmployee} onAuthLost={onAuthLost} />}
          {view.name === 'departments' && <DepartmentsView onAuthLost={onAuthLost} />}
          {view.name === 'onboarding' && <OnboardingView onOpen={openEmployee} onAuthLost={onAuthLost} />}
          {view.name === 'profile' && <MyProfileView onAuthLost={onAuthLost} />}
          {view.name === 'ai' && <AiApps onAuthLost={onAuthLost} />}
          {view.name === 'changes' && <ChangeLog records={RECORDS} onOpen={setView} onAuthLost={onAuthLost} />}
          {view.name === 'requests' && <ProfileRequestsView ownEmployeeId={ownEmployeeId} onOpen={openEmployee} onAuthLost={onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}
