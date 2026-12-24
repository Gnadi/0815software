import { useState } from 'react';
import type { Me } from '../shared/types';
import { AccessProvider, type AccessLevel } from './access';
import { api } from './api';
import { ItemsView } from './components/ItemsView';
import { LanguagePicker } from './components/LanguagePicker';
import { Login } from './components/Login';
import { t, verbatim } from './i18n';
import { NotRunning, SignInAgain, useSession } from './session';
import { useView, type Screens } from './view';

type View = { name: 'items' };

/** Every screen, and what its address carries (src/view.ts) — `item: ['id']` for one record. */
const SCREENS: Screens<View> = { items: [] };

const LEVELS: Record<AccessLevel, string> = { view: t('VIEW'), edit: t('EDIT'), manage: t('MANAGE') };

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const { view, go, restart } = useView<View>(SCREENS, { name: 'items' });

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

  return (
    <AccessProvider level={me.access}>
      <div className="shell">
        <SignInAgain session={session}>
          <Login onSuccess={session.start} />
        </SignInAgain>
        <aside className="sidebar">
          <div className="sidebar__brand mono">
            <span className="sidebar__num">{verbatim('{{N}}')}</span>
            <span>{t('{{TITLE_QUOTED}}')}</span>
          </div>
          <nav className="sidebar__nav">
            <button className={`sidebar__item mono ${view.name === 'items' ? 'is-active' : ''}`} onClick={() => go({ name: 'items' })}>
              {t('Items')}
            </button>
          </nav>
          <div className="sidebar__foot mono">
            <span>
              {me.username} · {LEVELS[me.access]}
            </span>
            <LanguagePicker />
            <button className="sidebar__logout mono" onClick={() => void session.signOut(api.logout)}>
              {t('LOG OUT ↗')}
            </button>
          </div>
        </aside>
        <main className="main">
          {view.name === 'items' && <ItemsView onAuthLost={onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}
