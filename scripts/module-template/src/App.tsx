import { useState } from 'react';
import type { Me } from '../shared/types';
import { AccessProvider, type AccessLevel } from './access';
import { api } from './api';
import { ChangeLog } from './components/ChangeLog';
import { ItemsView } from './components/ItemsView';
import { LanguagePicker } from './components/LanguagePicker';
import { Login } from './components/Login';
import { t, verbatim } from './i18n';
import { NotRunning, SignInAgain, useSession } from './session';
import { useView, type Screens } from './view';

type View = { name: 'items'; item?: number } | { name: 'changes' };

/**
 * Every screen, and what its address carries (src/view.ts). The addresses in
 * server/summary.ts name these screens (`/#items?item=12`), or a tap leads nowhere.
 */
const SCREENS: Screens<View> = { items: ['item?'], changes: [] };

/** Where a line of the change log leads: the collection in its route, and the screen of one record. */
const RECORDS: Record<string, (id: string) => View> = { items: (id) => ({ name: 'items', item: Number(id) }) };

const LEVELS: Record<AccessLevel, string> = { view: t('VIEW'), edit: t('EDIT'), manage: t('MANAGE') };

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const { view, setView, go, restart } = useView<View>(SCREENS, { name: 'items' });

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
            {me.access === 'manage' && (
              <button className={`sidebar__item mono ${view.name === 'changes' ? 'is-active' : ''}`} onClick={() => go({ name: 'changes' })}>
                {t('Change log')}
              </button>
            )}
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
          {view.name === 'items' && <ItemsView key={view.item} itemId={view.item} onShowAll={() => setView({ name: 'items' })} onAuthLost={onAuthLost} />}
          {view.name === 'changes' && <ChangeLog records={RECORDS} onOpen={setView} onAuthLost={onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}
