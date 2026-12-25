import { useState } from 'react';
import { AccessProvider, type AccessLevel } from './access';
import type { AppConfig } from '../shared/types';
import { api } from './api';
import { Login } from './components/Login';
import { Dashboard } from './components/Dashboard';
import { PipelineBoard } from './components/PipelineBoard';
import { DealDetailView } from './components/DealDetail';
import { ContactsView } from './components/ContactsView';
import { ContactDetailView } from './components/ContactDetail';
import { CompaniesView } from './components/CompaniesView';
import { CompanyDetailView } from './components/CompanyDetail';
import { FollowUpsView } from './components/FollowUpsView';
import { AiApps } from './components/AiApps';
import { ChangeLog } from './components/ChangeLog';
import { NotRunning, SignInAgain, useSession } from './session';
import { useView, type Screens } from './view';

export type View =
  | { name: 'dashboard' }
  | { name: 'pipeline' }
  | { name: 'deal'; id: number }
  | { name: 'contacts' }
  | { name: 'contact'; id: number }
  | { name: 'companies' }
  | { name: 'company'; id: number }
  | { name: 'followups' }
  | { name: 'ai' }
  | { name: 'changes' };

const NAV: { view: View; label: string; manage?: true }[] = [
  { view: { name: 'dashboard' }, label: 'Dashboard' },
  { view: { name: 'pipeline' }, label: 'Pipeline' },
  { view: { name: 'contacts' }, label: 'Contacts' },
  { view: { name: 'companies' }, label: 'Companies' },
  { view: { name: 'followups' }, label: 'Follow-ups' },
  { view: { name: 'ai' }, label: 'AI apps' },
  { view: { name: 'changes' }, label: 'Change log', manage: true },
];

/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<View> = {
  dashboard: [],
  pipeline: [],
  deal: ['id'],
  contacts: [],
  contact: ['id'],
  companies: [],
  company: ['id'],
  followups: [],
  ai: [],
  changes: [],
};

/** Where a line of the change log leads: the collection in its route, and the screen of one record. */
const RECORDS: Record<string, (id: string) => View> = {
  deals: (id) => ({ name: 'deal', id: Number(id) }),
  contacts: (id) => ({ name: 'contact', id: Number(id) }),
  companies: (id) => ({ name: 'company', id: Number(id) }),
};

export function App() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [access, setAccess] = useState<AccessLevel>('view');
  const { view, setView, go, restart } = useView<View>(SCREENS, { name: 'dashboard' });

  const session = useSession(async () => {
    // /api/config doubles as the session probe — and is the ONE source
    // of the pipeline stages for the whole UI.
    setConfig(await api.config());
    const me = await api.me();
    setAccess(me.access);
    return me.username;
  }, restart);
  const { onAuthLost } = session;

  if (!session.running || !config) {
    return (
      <NotRunning session={session}>
        <Login onSuccess={session.start} />
      </NotRunning>
    );
  }

  const activeNav: string =
    view.name === 'deal'
      ? 'pipeline'
      : view.name === 'contact'
        ? 'contacts'
        : view.name === 'company'
          ? 'companies'
          : view.name;

  return (
    <AccessProvider level={access}>
      <div className="shell">
        <SignInAgain session={session}>
          <Login onSuccess={session.start} />
        </SignInAgain>
        <aside className="sidebar">
          <div className="sidebar__brand mono">
            <span className="sidebar__num">MOD-10</span>
            <span>CRM LITE</span>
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
            <span>0815SOFTWARE · AGPL-3.0</span>
            <button
              className="sidebar__logout mono"
              onClick={() => {
                void session.signOut(api.logout);
              }}
            >
              LOG OUT ↗
            </button>
          </div>
        </aside>
        <main className="main">
          {view.name === 'dashboard' && <Dashboard onAuthLost={onAuthLost} />}
          {view.name === 'pipeline' && (
            <PipelineBoard config={config} onOpen={(id) => setView({ name: 'deal', id })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'deal' && (
            <DealDetailView
              id={view.id}
              config={config}
              onBack={() => setView({ name: 'pipeline' })}
              onOpenContact={(id) => setView({ name: 'contact', id })}
              onOpenCompany={(id) => setView({ name: 'company', id })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'contacts' && (
            <ContactsView onOpen={(id) => setView({ name: 'contact', id })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'contact' && (
            <ContactDetailView
              id={view.id}
              config={config}
              onBack={() => setView({ name: 'contacts' })}
              onOpenDeal={(id) => setView({ name: 'deal', id })}
              onOpenCompany={(id) => setView({ name: 'company', id })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'companies' && (
            <CompaniesView onOpen={(id) => setView({ name: 'company', id })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'company' && (
            <CompanyDetailView
              id={view.id}
              onBack={() => setView({ name: 'companies' })}
              onOpenContact={(id) => setView({ name: 'contact', id })}
              onOpenDeal={(id) => setView({ name: 'deal', id })}
              onDeleted={() => setView({ name: 'companies' })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'followups' && (
            <FollowUpsView
              onOpenDeal={(id) => setView({ name: 'deal', id })}
              onOpenContact={(id) => setView({ name: 'contact', id })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'ai' && <AiApps onAuthLost={onAuthLost} />}
          {view.name === 'changes' && <ChangeLog records={RECORDS} onOpen={setView} onAuthLost={onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}
