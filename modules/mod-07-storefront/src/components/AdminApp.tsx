import { useEffect } from 'react';
import { t, verbatim } from '../i18n';
import { LanguagePicker } from './LanguagePicker';
import { admin } from '../api';
import { CategoriesAdmin } from './CategoriesAdmin';
import { ChangeLog } from './ChangeLog';
import { Login } from './Login';
import { OrderDetailAdmin } from './OrderDetailAdmin';
import { OrdersAdmin } from './OrdersAdmin';
import { ProductsAdmin } from './ProductsAdmin';
import { SettingsAdmin } from './SettingsAdmin';
import { WithdrawalsAdmin } from './WithdrawalsAdmin';
import { NotRunning, SignInAgain, useSession } from '../session';
import { useView, type Screens } from '../view';

export type AdminView =
  | { name: 'orders' }
  | { name: 'order'; id: number }
  | { name: 'products' }
  | { name: 'categories' }
  | { name: 'withdrawals' }
  | { name: 'settings' }
  | { name: 'changes' };

const NAV: { view: AdminView; label: string }[] = [
  { view: { name: 'orders' }, label: t('Orders{#shop}') },
  { view: { name: 'products' }, label: t('Products') },
  { view: { name: 'categories' }, label: t('Categories') },
  { view: { name: 'withdrawals' }, label: t('Withdrawals') },
  { view: { name: 'settings' }, label: t('Shop settings') },
  { view: { name: 'changes' }, label: t('Change log') },
];

/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<AdminView> = {
  orders: [],
  order: ['id'],
  products: [],
  categories: [],
  withdrawals: [],
  settings: [],
  changes: [],
};

/** Where a line of the change log leads: the collection in its route, and the screen of one record. */
const RECORDS: Record<string, (id: string) => AdminView> = {
  orders: (id) => ({ name: 'order', id: Number(id) }),
};

export function AdminApp() {
  const { view, setView, go, restart } = useView<AdminView>(SCREENS, { name: 'orders' }, { base: '/admin' });
  const session = useSession(async () => (await admin.me()).username, restart);
  const { onAuthLost } = session;

  const activeNav = view.name === 'order' ? 'orders' : view.name;
  useEffect(() => {
    document.title = t('{label} · Storefront admin', { label: NAV.find((n) => n.view.name === activeNav)!.label });
  }, [activeNav]);

  if (!session.running) {
    return (
      <NotRunning session={session}>
        <Login onSuccess={session.start} />
      </NotRunning>
    );
  }

  return (
    <div className="shell">
      <SignInAgain session={session}>
        <Login onSuccess={session.start} />
      </SignInAgain>
      <aside className="sidebar">
        <div className="sidebar__brand mono">
          <span className="sidebar__num">{verbatim('MOD-07')}</span>
          <span>{t('STOREFRONT · ADMIN')}</span>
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
          <a className="sidebar__item mono" href="/">
            {t('View shop ↗')}
          </a>
        </nav>
        <div className="sidebar__foot mono">
          <span>{verbatim('0815SOFTWARE · AGPL-3.0')}</span>
          <LanguagePicker />
          <button
            className="sidebar__logout mono"
            onClick={() => {
              void session.signOut(admin.logout);
            }}
          >
            {t('LOG OUT ↗')}
          </button>
        </div>
      </aside>
      <main className="main">
        {view.name === 'orders' && (
          <OrdersAdmin onOpen={(id) => setView({ name: 'order', id })} onAuthLost={onAuthLost} />
        )}
        {view.name === 'order' && (
          <OrderDetailAdmin
            id={view.id}
            onBack={() => setView({ name: 'orders' })}
            onAuthLost={onAuthLost}
          />
        )}
        {view.name === 'products' && <ProductsAdmin onAuthLost={onAuthLost} />}
        {view.name === 'categories' && <CategoriesAdmin onAuthLost={onAuthLost} />}
        {view.name === 'withdrawals' && (
          <WithdrawalsAdmin onOpenOrder={(id) => setView({ name: 'order', id })} onAuthLost={onAuthLost} />
        )}
        {view.name === 'settings' && <SettingsAdmin onAuthLost={onAuthLost} />}
        {view.name === 'changes' && <ChangeLog records={RECORDS} onOpen={setView} onAuthLost={onAuthLost} base="/api/admin" />}
      </main>
    </div>
  );
}
