import { useState } from 'react';
import type { Me } from '../shared/types';
import { AccessProvider } from './access';
import { api } from './api';
import { Login } from './components/Login';
import { OrderDetail } from './components/OrderDetail';
import { OrdersView } from './components/OrdersView';
import { SettingsView } from './components/SettingsView';
import { AiApps } from './components/AiApps';
import { NotRunning, SignInAgain, useSession } from './session';
import { useView, type Screens } from './view';

type View = { name: 'orders' } | { name: 'order'; id: number } | { name: 'settings' } | { name: 'ai' };

/**
 * The view a path asks for — the destinations server/summary.ts links to and
 * a shell hands off into. Read once on load; navigation after is state.
 */
/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<View> = {
  orders: [],
  order: ['id'],
  settings: [],
  ai: [],
};

export function initialView(path: string): View {
  const order = /^\/orders\/(\d+)$/.exec(path);
  if (order) return { name: 'order', id: Number(order[1]) };
  return path === '/settings' ? { name: 'settings' } : { name: 'orders' };
}

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const { view, setView, go, restart } = useView<View>(SCREENS, () => initialView(window.location.pathname));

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
            <span className="sidebar__num">MOD-17</span>
            <span>ORDERS & DELIVERY NOTES</span>
          </div>
          <nav className="sidebar__nav">
            <button className={`sidebar__item mono ${view.name === 'orders' || view.name === 'order' ? 'is-active' : ''}`} onClick={() => go({ name: 'orders' })}>
              Orders
            </button>
            <button className={`sidebar__item mono ${view.name === 'settings' ? 'is-active' : ''}`} onClick={() => go({ name: 'settings' })}>
              Settings
            </button>
            <button className={`sidebar__item mono ${view.name === 'ai' ? 'is-active' : ''}`} onClick={() => go({ name: 'ai' })}>
              AI apps
            </button>
          </nav>
          <div className="sidebar__foot mono">
            <span>
              {me.username} · {me.access.toUpperCase()}
            </span>
            <button className="sidebar__logout mono" onClick={() => void session.signOut(api.logout)}>
              LOG OUT ↗
            </button>
          </div>
        </aside>
        <main className="main">
          {view.name === 'orders' && <OrdersView onOpen={(id) => setView({ name: 'order', id })} onAuthLost={onAuthLost} />}
          {view.name === 'settings' && <SettingsView onAuthLost={onAuthLost} />}
          {view.name === 'ai' && <AiApps onAuthLost={onAuthLost} />}
          {view.name === 'order' && <OrderDetail id={view.id} onBack={() => setView({ name: 'orders' })} onAuthLost={onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}
