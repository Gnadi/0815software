import { useState } from 'react';
import { AccessProvider, type AccessLevel } from './access';
import type { Warehouse } from '../shared/types';
import { api } from './api';
import { AiApps } from './components/AiApps';
import { LanguagePicker } from './components/LanguagePicker';
import { ChangeLog } from './components/ChangeLog';
import { Login } from './components/Login';
import { ProductDetail } from './components/ProductDetail';
import { ProductsView } from './components/ProductsView';
import { PurchaseOrderView } from './components/PurchaseOrderView';
import { PurchaseOrdersView } from './components/PurchaseOrdersView';
import { SitesView } from './components/SitesView';
import { StockOverview } from './components/StockOverview';
import { NotRunning, SignInAgain, useSession } from './session';
import { useView, type Screens } from './view';
import { t, verbatim } from './i18n';

export type View =
  | { name: 'stock' }
  | { name: 'products' }
  | { name: 'product'; id: number }
  | { name: 'pos' }
  | { name: 'po'; id: number }
  | { name: 'sites' }
  | { name: 'ai' }
  | { name: 'changes' };

const NAV: { view: View; label: string; manage?: true }[] = [
  { view: { name: 'stock' }, label: t('Stock') },
  { view: { name: 'products' }, label: t('Products') },
  { view: { name: 'pos' }, label: t('Purchase Orders') },
  { view: { name: 'sites' }, label: t('Warehouses & suppliers') },
  { view: { name: 'ai' }, label: t('AI apps') },
  { view: { name: 'changes' }, label: t('Change log'), manage: true },
];

/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<View> = {
  stock: [],
  products: [],
  product: ['id'],
  pos: [],
  po: ['id'],
  sites: [],
  ai: [],
  changes: [],
};

/** Where a line of the change log leads: the collection in its route, and the screen of one record. */
const RECORDS: Record<string, (id: string) => View> = {
  products: (id) => ({ name: 'product', id: Number(id) }),
  'purchase-orders': (id) => ({ name: 'po', id: Number(id) }),
};

export function App() {
  const [warehouses, setWarehouses] = useState<Warehouse[] | null>(null);
  const [access, setAccess] = useState<AccessLevel>('view');
  const { view, setView, go, restart } = useView<View>(SCREENS, { name: 'stock' });

  const session = useSession(async () => {
    const { warehouses: list } = await api.warehouses();
    setWarehouses(list);
    const me = await api.me();
    setAccess(me.access);
    return me.username;
  }, restart);
  const { onAuthLost } = session;

  if (!session.running || !warehouses) {
    return (
      <NotRunning session={session}>
        <Login onSuccess={session.start} />
      </NotRunning>
    );
  }

  const activeNav = view.name === 'product' ? 'products' : view.name === 'po' ? 'pos' : view.name;

  return (
    <AccessProvider level={access}>
      <div className="shell">
        <SignInAgain session={session}>
          <Login onSuccess={session.start} />
        </SignInAgain>
        <aside className="sidebar">
          <div className="sidebar__brand mono">
            <span className="sidebar__num">{verbatim('MOD-03')}</span>
            <span>{t('INVENTORY MANAGEMENT')}</span>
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
          {view.name === 'stock' && (
            <StockOverview
              warehouses={warehouses}
              onOpenProduct={(id) => setView({ name: 'product', id })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'products' && (
            <ProductsView onOpen={(id) => setView({ name: 'product', id })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'product' && (
            <ProductDetail
              id={view.id}
              onBack={() => setView({ name: 'products' })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'pos' && (
            <PurchaseOrdersView onOpen={(id) => setView({ name: 'po', id })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'po' && (
            <PurchaseOrderView
              id={view.id}
              warehouses={warehouses}
              onBack={() => setView({ name: 'pos' })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'sites' && <SitesView warehouses={warehouses} onWarehousesChanged={session.start} onAuthLost={onAuthLost} />}
          {view.name === 'ai' && <AiApps onAuthLost={onAuthLost} />}
          {view.name === 'changes' && <ChangeLog records={RECORDS} onOpen={setView} onAuthLost={onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}
