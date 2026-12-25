import { useState } from 'react';
import { AccessProvider, type AccessLevel } from './access';
import { api } from './api';
import { CustomersView } from './components/CustomersView';
import { Dashboard } from './components/Dashboard';
import { LanguagePicker } from './components/LanguagePicker';
import { t, verbatim } from './i18n';
import { Login } from './components/Login';
import { OfferDetail } from './components/OfferDetail';
import { OfferEditor } from './components/OfferEditor';
import { OffersView } from './components/OffersView';
import { PublicOffer } from './components/PublicOffer';
import { AiApps } from './components/AiApps';
import { ChangeLog } from './components/ChangeLog';
import { NotRunning, SignInAgain, useSession } from './session';
import { Draft } from './unsaved';
import { useView, type Screens } from './view';

export type View =
  | { name: 'dashboard' }
  | { name: 'offers'; status?: string }
  | { name: 'offer'; id: number }
  | { name: 'editor'; id: number | null }
  | { name: 'customers' }
  | { name: 'ai' }
  | { name: 'changes' };

/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<View> = {
  dashboard: [],
  offers: ['status?'],
  offer: ['id'],
  editor: ['id'],
  customers: [],
  ai: [],
  changes: [],
};

/** Where a line of the change log leads: the collection in its route, and the screen of one record. */
const RECORDS: Record<string, (id: string) => View> = {
  offers: (id) => ({ name: 'offer', id: Number(id) }),
};

const NAV: { view: View; label: string; manage?: true }[] = [
  { view: { name: 'dashboard' }, label: t('Dashboard') },
  { view: { name: 'offers' }, label: t('Offers') },
  { view: { name: 'customers' }, label: t('Customers') },
  { view: { name: 'ai' }, label: t('AI apps') },
  { view: { name: 'changes' }, label: t('Change log'), manage: true },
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
  const { view, setView, go, restart } = useView<View>(SCREENS, { name: 'dashboard' }, { passing: ['editor'] });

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
            <span className="sidebar__num">{verbatim('MOD-13')}</span>
            <span>{t('OFFERS')}</span>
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
          {view.name === 'changes' && <ChangeLog records={RECORDS} onOpen={setView} onAuthLost={onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}
