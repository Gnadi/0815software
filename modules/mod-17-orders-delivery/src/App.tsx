import { useState } from 'react';
import type { Me } from '../shared/types';
import { AccessProvider } from './access';
import { api } from './api';
import { LanguagePicker } from './components/LanguagePicker';
import { Login } from './components/Login';
import { OrderDetail } from './components/OrderDetail';
import { OrdersView } from './components/OrdersView';
import { SettingsView } from './components/SettingsView';
import { AiApps } from './components/AiApps';
import { ChangeLog } from './components/ChangeLog';
import { NotRunning, SignInAgain, useSession } from './session';
import { useView, type Screens } from './view';
import { t, verbatim } from './i18n';

type View = { name: 'orders' } | { name: 'order'; id: number } | { name: 'settings' } | { name: 'ai' } | { name: 'changes' };

/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<View> = {
  orders: [],
  order: ['id'],
  settings: [],
  ai: [],
  changes: [],
};

/** Where a line of the change log leads: the collection in its route, and the screen of one record. */
const RECORDS: Record<string, (id: string) => View> = {
  orders: (id) => ({ name: 'order', id: Number(id) }),
};

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const { view, setView, go, restart } = useView<View>(SCREENS, { name: 'orders' });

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
            <span className="sidebar__num">{verbatim('MOD-17')}</span>
            <span>{t('ORDERS & DELIVERY NOTES')}</span>
          </div>
          <nav className="sidebar__nav">
            <button className={`sidebar__item mono ${view.name === 'orders' || view.name === 'order' ? 'is-active' : ''}`} onClick={() => go({ name: 'orders' })}>
              {t('Orders')}
            </button>
            <button className={`sidebar__item mono ${view.name === 'settings' ? 'is-active' : ''}`} onClick={() => go({ name: 'settings' })}>
              {t('Settings')}
            </button>
            <button className={`sidebar__item mono ${view.name === 'ai' ? 'is-active' : ''}`} onClick={() => go({ name: 'ai' })}>
              {t('AI apps')}
            </button>
            {me.access === 'manage' && (
              <button className={`sidebar__item mono ${view.name === 'changes' ? 'is-active' : ''}`} onClick={() => go({ name: 'changes' })}>
                {t('Change log')}
              </button>
            )}
          </nav>
          <div className="sidebar__foot mono">
            <span>
              {me.username} · {me.access.toUpperCase()}
            </span>
            <LanguagePicker />
            <button className="sidebar__logout mono" onClick={() => void session.signOut(api.logout)}>
              {t('LOG OUT ↗')}
            </button>
          </div>
        </aside>
        <main className="main">
          {view.name === 'orders' && <OrdersView onOpen={(id) => setView({ name: 'order', id })} onAuthLost={onAuthLost} />}
          {view.name === 'settings' && <SettingsView onAuthLost={onAuthLost} />}
          {view.name === 'ai' && <AiApps onAuthLost={onAuthLost} />}
          {view.name === 'changes' && <ChangeLog records={RECORDS} onOpen={setView} onAuthLost={onAuthLost} />}
          {view.name === 'order' && <OrderDetail id={view.id} onBack={() => setView({ name: 'orders' })} onAuthLost={onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}
