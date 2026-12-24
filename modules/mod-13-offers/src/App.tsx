import { useState } from 'react';
import { AccessProvider, type AccessLevel } from './access';
import { api } from './api';
import { CustomersView } from './components/CustomersView';
import { Dashboard } from './components/Dashboard';
import { Login } from './components/Login';
import { OfferDetail } from './components/OfferDetail';
import { OfferEditor } from './components/OfferEditor';
import { OffersView } from './components/OffersView';
import { PublicOffer } from './components/PublicOffer';
import { AiApps } from './components/AiApps';
import { NotRunning, SignInAgain, useSession } from './session';
import { Draft } from './unsaved';
import { useView, type Screens } from './view';

export type View =
  | { name: 'dashboard' }
  | { name: 'offers'; status?: string }
  | { name: 'offer'; id: number }
  | { name: 'editor'; id: number | null }
  | { name: 'customers' }
  | { name: 'ai' };

/**
 * The staff view a path asks for, or the dashboard when it asks for nothing.
 *
 * These are the destinations `server/summary.ts` puts in its `href`s and the
 * ones MOD-15 Workspace hands off into, so the two must agree — a summary
 * pointing at `/offers?status=sent` and an app that ignored the path would
 * "work" by silently landing everyone on the dashboard, which looks like a
 * dead link and reads like a bug in the shell.
 *
 * Read once on load; from then on the open screen stands behind the `#`
 * (src/view.ts).
 */
/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<View> = {
  dashboard: [],
  offers: ['status?'],
  offer: ['id'],
  editor: ['id'],
  customers: [],
  ai: [],
};

export function initialView(path: string, search: string): View {
  const detail = /^\/offers\/(\d+)$/.exec(path);
  if (detail) return { name: 'offer', id: Number(detail[1]) };
  if (path === '/offers/new') return { name: 'editor', id: null };
  if (path === '/offers') {
    const status = new URLSearchParams(search).get('status');
    return { name: 'offers', status: status ?? undefined };
  }
  if (path === '/customers') return { name: 'customers' };
  return { name: 'dashboard' };
}

const NAV: { view: View; label: string }[] = [
  { view: { name: 'dashboard' }, label: 'Dashboard' },
  { view: { name: 'offers' }, label: 'Offers' },
  { view: { name: 'customers' }, label: 'Customers' },
  { view: { name: 'ai' }, label: 'AI apps' },
];

/**
 * One app, two faces. The path decides once, on load:
 *
 *   /offer/:ref?token=… → the public acceptance page (no login)
 *   everything else      → the staff face (login + management)
 *
 * Which screen of the staff face is open stands behind the `#` (src/view.ts).
 */
export function App() {
  const path = window.location.pathname;
  const offerMatch = /^\/offer\/([^/]+)$/.exec(path);
  if (offerMatch) {
    const token = new URLSearchParams(window.location.search).get('token') ?? '';
    return <PublicOffer refId={decodeURIComponent(offerMatch[1]!)} token={token} />;
  }
  return <AdminApp />;
}

function AdminApp() {
  const [access, setAccess] = useState<AccessLevel>('view');
  const { view, setView, go, restart } = useView<View>(SCREENS, () => initialView(window.location.pathname, window.location.search), { passing: ['editor'] });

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
    view.name === 'offer' || view.name === 'editor' ? 'offers' : view.name;

  return (
    <AccessProvider level={access}>
      <div className="shell">
        <SignInAgain session={session}>
          <Login onSuccess={session.start} />
        </SignInAgain>
        <aside className="sidebar">
          <div className="sidebar__brand mono">
            <span className="sidebar__num">MOD-13</span>
            <span>OFFERS</span>
          </div>
          <nav className="sidebar__nav">
            {NAV.map(({ view: target, label }) => (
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
            <span>0815SOFTWARE · MIT</span>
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
          {view.name === 'dashboard' && (
            <Dashboard onOpen={(id) => setView({ name: 'offer', id })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'offers' && (
            <OffersView
              initialStatus={view.status}
              onOpen={(id) => setView({ name: 'offer', id })}
              onNew={() => setView({ name: 'editor', id: null })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'offer' && (
            <OfferDetail
              id={view.id}
              onBack={() => setView({ name: 'offers' })}
              onEdit={(id) => setView({ name: 'editor', id })}
              onOpen={(id) => setView({ name: 'offer', id })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'editor' && (
            <Draft>
              <OfferEditor
                id={view.id}
                onDone={(id) => setView(id === null ? { name: 'offers' } : { name: 'offer', id })}
                onAuthLost={onAuthLost}
              />
            </Draft>
          )}
          {view.name === 'customers' && <CustomersView onAuthLost={onAuthLost} />}
          {view.name === 'ai' && <AiApps onAuthLost={onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}
