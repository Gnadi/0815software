import { useState } from 'react';
import type { CustomerProfile } from '../shared/types';
import { api } from './api';
import { Account } from './components/Account';
import { DocumentsList } from './components/DocumentsList';
import { LanguagePicker } from './components/LanguagePicker';
import { t, verbatim } from './i18n';
import { Login } from './components/Login';
import { OrderDetail } from './components/OrderDetail';
import { OrdersList } from './components/OrdersList';
import { NotRunning, SignInAgain, useSession } from './session';
import { useView, type Screens } from './view';

export type View =
  | { name: 'orders' }
  | { name: 'order'; id: number }
  | { name: 'documents' }
  | { name: 'account' };

const NAV: { view: View; label: string }[] = [
  { view: { name: 'orders' }, label: t('Orders{#shop}') },
  { view: { name: 'documents' }, label: t('Documents') },
  { view: { name: 'account' }, label: t('Account') },
];

/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<View> = {
  orders: [],
  order: ['id'],
  documents: [],
  account: [],
};

export function App() {
  const [customer, setCustomer] = useState<CustomerProfile | null>(null);
  const { view, setView, go, restart } = useView<View>(SCREENS, { name: 'orders' });

  const session = useSession(async () => {
    const { customer: profile } = await api.me();
    setCustomer(profile);
    return profile.email;
  }, restart);
  const { onAuthLost } = session;

  if (!session.running || !customer) {
    return (
      <NotRunning session={session}>
        <Login onSuccess={session.start} />
      </NotRunning>
    );
  }

  const activeNav = view.name === 'order' ? 'orders' : view.name;

  return (
    <div className="shell">
      <SignInAgain session={session}>
        <Login onSuccess={session.start} />
      </SignInAgain>
      <aside className="sidebar">
        <div className="sidebar__brand mono">
          <span className="sidebar__num">{verbatim('MOD-01')}</span>
          <span>{t('CUSTOMER PORTAL')}</span>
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
          <span className="sidebar__who">{customer.email}</span>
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
        {view.name === 'orders' && (
          <OrdersList onOpen={(id) => setView({ name: 'order', id })} onAuthLost={onAuthLost} />
        )}
        {view.name === 'order' && (
          <OrderDetail id={view.id} onBack={() => setView({ name: 'orders' })} onAuthLost={onAuthLost} />
        )}
        {view.name === 'documents' && <DocumentsList onAuthLost={onAuthLost} />}
        {view.name === 'account' && (
          <Account customer={customer} onAuthLost={onAuthLost} />
        )}
      </main>
    </div>
  );
}
