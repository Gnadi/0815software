import { useState } from 'react';
import type { UserProfile } from '../shared/types';
import { api } from './api';
import { LanguagePicker } from './components/LanguagePicker';
import { globalRole } from './format';
import { t, verbatim } from './i18n';
import { Login } from './components/Login';
import { MattersList } from './components/MattersList';
import { MatterDetail } from './components/MatterDetail';
import { ChangeLog } from './components/ChangeLog';
import { DocumentDetail } from './components/DocumentDetail';
import { DocumentsView } from './components/DocumentsView';
import { UsersView } from './components/UsersView';
import { Account } from './components/Account';
import { RetentionView } from './components/RetentionView';
import { SettingsView } from './components/SettingsView';
import { SharePage } from './components/SharePage';
import { NotRunning, SignInAgain, useSession } from './session';
import { useView, type Screens } from './view';

export type View =
  | { name: 'matters' }
  | { name: 'matter'; id: number }
  | { name: 'document'; id: number }
  | { name: 'documents' }
  | { name: 'users' }
  | { name: 'retention' }
  | { name: 'settings' }
  | { name: 'changes' }
  | { name: 'account' };

/** A share link (/s/<token>) is the public page — no login, no shell. */
export function App() {
  const shared = /^\/s\/([A-Za-z0-9_-]{20,100})$/.exec(window.location.pathname);
  if (shared) return <SharePage token={shared[1]!} />;
  return <Signed />;
}

/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<View> = {
  matters: [],
  matter: ['id'],
  document: ['id'],
  documents: [],
  users: [],
  retention: [],
  settings: [],
  changes: [],
  account: [],
};

/** Where a line of the change log leads: the collection in its route, and the screen of one record. */
const RECORDS: Record<string, (id: string) => View> = {
  documents: (id) => ({ name: 'document', id: Number(id) }),
  matters: (id) => ({ name: 'matter', id: Number(id) }),
};

function Signed() {
  const [user, setUser] = useState<UserProfile | null>(null);
  const { view, setView, go, restart } = useView<View>(SCREENS, { name: 'matters' });

  const session = useSession(async () => {
    const { user: profile } = await api.me();
    setUser(profile);
    return profile.username;
  }, restart);
  const { onAuthLost } = session;

  if (!session.running || !user) {
    return (
      <NotRunning session={session}>
        <Login onSuccess={session.start} />
      </NotRunning>
    );
  }

  const nav: { view: View; label: string }[] = [
    { view: { name: 'matters' }, label: t('Matters') },
    { view: { name: 'documents' }, label: t('All Documents') },
    ...(user.role === 'admin'
      ? [
          { view: { name: 'users' } as View, label: t('Users') },
          { view: { name: 'retention' } as View, label: t('Retention') },
          { view: { name: 'settings' } as View, label: t('Settings') },
          { view: { name: 'changes' } as View, label: t('Change log') },
        ]
      : []),
    { view: { name: 'account' }, label: t('Account') },
  ];
  const activeNav =
    view.name === 'matter' ? 'matters' : view.name === 'document' ? 'documents' : view.name;

  return (
    <div className="shell">
      <SignInAgain session={session}>
        <Login onSuccess={session.start} />
      </SignInAgain>
      <aside className="sidebar">
        <div className="sidebar__brand mono">
          <span className="sidebar__num">{verbatim('MOD-09')}</span>
          <span>{t('DOCUMENT MANAGEMENT')}</span>
        </div>
        <nav className="sidebar__nav">
          {nav.map(({ view: target, label }) => (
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
          <span className="sidebar__who">
            {user.name} · {globalRole(user.role).toUpperCase()}
          </span>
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
        {view.name === 'matters' && (
          <MattersList onOpen={(id) => setView({ name: 'matter', id })} onAuthLost={onAuthLost} />
        )}
        {view.name === 'matter' && (
          <MatterDetail
            id={view.id}
            user={user}
            onBack={() => setView({ name: 'matters' })}
            onOpenDocument={(id) => setView({ name: 'document', id })}
            onAuthLost={onAuthLost}
          />
        )}
        {view.name === 'document' && (
          <DocumentDetail
            id={view.id}
            onBack={() => setView({ name: 'documents' })}
            onOpenMatter={(id) => setView({ name: 'matter', id })}
            onAuthLost={onAuthLost}
          />
        )}
        {view.name === 'documents' && (
          <DocumentsView onOpen={(id) => setView({ name: 'document', id })} onAuthLost={onAuthLost} />
        )}
        {view.name === 'users' && <UsersView me={user.id} onAuthLost={onAuthLost} />}
        {view.name === 'retention' && <RetentionView onOpenDocument={(id) => setView({ name: 'document', id })} onAuthLost={onAuthLost} />}
        {view.name === 'settings' && <SettingsView onAuthLost={onAuthLost} />}
        {view.name === 'changes' && <ChangeLog records={RECORDS} onOpen={setView} onAuthLost={onAuthLost} />}
        {view.name === 'account' && <Account user={user} onAuthLost={onAuthLost} />}
      </main>
    </div>
  );
}
