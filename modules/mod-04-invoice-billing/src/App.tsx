import { useState } from 'react';
import { AccessProvider, type AccessLevel } from './access';
import { api } from './api';
import { BillsView } from './components/BillsView';
import { CreditorsView } from './components/CreditorsView';
import { CustomerLedger } from './components/CustomerLedger';
import { CustomersView } from './components/CustomersView';
import { DunningView } from './components/DunningView';
import { ExportView } from './components/ExportView';
import { SettingsView } from './components/SettingsView';
import { InvoiceDetail } from './components/InvoiceDetail';
import { InvoiceEditor } from './components/InvoiceEditor';
import { IncomingPaymentsView } from './components/IncomingPaymentsView';
import { InvoicesView } from './components/InvoicesView';
import { LanguagePicker } from './components/LanguagePicker';
import { t, verbatim } from './i18n';
import { Login } from './components/Login';
import { PaymentRunDetailView, PaymentRunsView } from './components/PaymentRunsView';
import { RecurringView } from './components/RecurringView';
import { AiApps } from './components/AiApps';
import { ChangeLog } from './components/ChangeLog';
import { NotRunning, SignInAgain, useSession } from './session';
import { Draft } from './unsaved';
import { useView, type Screens } from './view';

export type View =
  | { name: 'invoices'; status?: string }
  | { name: 'invoice'; id: number }
  | { name: 'editor'; id: number | null }
  | { name: 'customers' }
  | { name: 'ledger'; id: number }
  | { name: 'bills'; bill?: number }
  | { name: 'creditors' }
  | { name: 'runs' }
  | { name: 'run'; id: number }
  | { name: 'incoming' }
  | { name: 'exports' }
  | { name: 'dunning' }
  | { name: 'recurring' }
  | { name: 'settings' }
  | { name: 'ai' }
  | { name: 'changes' };

const NAV: { view: View; label: string; manage?: true }[] = [
  { view: { name: 'invoices' }, label: t('Invoices') },
  { view: { name: 'customers' }, label: t('Customers') },
  // The same invoice every period, as drafts to check and send.
  { view: { name: 'recurring' }, label: t('Recurring') },
  // Money coming in. Present in every deployment: without a bank connection
  // the screen says so and points back at the invoice, which is where a
  // payment has always been recorded.
  { view: { name: 'incoming' }, label: t('Incoming payments') },
  // Money that should have come in: reminders, level by level.
  { view: { name: 'dunning' }, label: t('Dunning') },
  // Money going out. The same module, the other direction.
  { view: { name: 'bills' }, label: t('Bills') },
  { view: { name: 'runs' }, label: t('Payment runs') },
  { view: { name: 'creditors' }, label: t('Creditors') },
  // For the tax adviser: DATEV / BMD, and the e-invoicing self-check.
  { view: { name: 'exports' }, label: t('Exports') },
  // The admin's: the seller (letterhead, e-invoice data) and the DATEV / BMD settings.
  { view: { name: 'settings' }, label: t('Settings') },
  // Connect an AI assistant over MCP (server/mcp.ts).
  { view: { name: 'ai' }, label: t('AI apps') },
  { view: { name: 'changes' }, label: t('Change log'), manage: true },
];

/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<View> = {
  invoices: ['status?'],
  invoice: ['id'],
  editor: ['id'],
  customers: [],
  ledger: ['id'],
  bills: ['bill?'],
  creditors: [],
  runs: [],
  run: ['id'],
  incoming: [],
  exports: [],
  dunning: [],
  recurring: [],
  settings: [],
  ai: [],
  changes: [],
};

/** Where a line of the change log leads: the collection in its route, and the screen of one record. */
const RECORDS: Record<string, (id: string) => View> = {
  invoices: (id) => ({ name: 'invoice', id: Number(id) }),
  customers: (id) => ({ name: 'ledger', id: Number(id) }),
  'payment-runs': (id) => ({ name: 'run', id: Number(id) }),
  bills: (id) => ({ name: 'bills', bill: Number(id) }),
};

export function App() {
  const [access, setAccess] = useState<AccessLevel>('view');
  const { view, setView, go, restart } = useView<View>(SCREENS, { name: 'invoices' }, { passing: ['editor'] });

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
    view.name === 'invoice' || view.name === 'editor'
      ? 'invoices'
      : view.name === 'ledger'
        ? 'customers'
        : view.name === 'run'
          ? 'runs'
          : view.name;

  return (
    <AccessProvider level={access}>
      <div className="shell">
        <SignInAgain session={session}>
          <Login onSuccess={session.start} />
        </SignInAgain>
        <aside className="sidebar">
          <div className="sidebar__brand mono">
            <span className="sidebar__num">{verbatim('MOD-04')}</span>
            <span>{t('INVOICE & BILLING')}</span>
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
          {view.name === 'invoices' && (
            <InvoicesView
              initialStatus={view.status}
              onOpen={(id) => setView({ name: 'invoice', id })}
              onNew={() => setView({ name: 'editor', id: null })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'invoice' && (
            <InvoiceDetail
              id={view.id}
              onBack={() => setView({ name: 'invoices' })}
              onEdit={(id) => setView({ name: 'editor', id })}
              onOpenLedger={(id) => setView({ name: 'ledger', id })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'editor' && (
            <Draft>
              <InvoiceEditor
                id={view.id}
                onDone={(id) => setView(id === null ? { name: 'invoices' } : { name: 'invoice', id })}
                onAuthLost={onAuthLost}
              />
            </Draft>
          )}
          {view.name === 'customers' && (
            <CustomersView onOpenLedger={(id) => setView({ name: 'ledger', id })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'ledger' && (
            <CustomerLedger
              id={view.id}
              onBack={() => setView({ name: 'customers' })}
              onOpenInvoice={(id) => setView({ name: 'invoice', id })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'bills' && (
            <BillsView key={view.bill} billId={view.bill} onShowAll={() => setView({ name: 'bills' })} onOpenRun={(id) => setView({ name: 'run', id })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'creditors' && <CreditorsView onAuthLost={onAuthLost} />}
          {view.name === 'exports' && (
            <ExportView onOpenSettings={() => setView({ name: 'settings' })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'settings' && <SettingsView onAuthLost={onAuthLost} />}
          {view.name === 'incoming' && <IncomingPaymentsView onAuthLost={onAuthLost} />}
          {view.name === 'dunning' && (
            <DunningView onOpenInvoice={(id) => setView({ name: 'invoice', id })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'recurring' && (
            <RecurringView onOpenInvoice={(id) => setView({ name: 'invoice', id })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'runs' && (
            <PaymentRunsView onOpen={(id) => setView({ name: 'run', id })} onAuthLost={onAuthLost} />
          )}
          {view.name === 'run' && (
            <PaymentRunDetailView
              id={view.id}
              onBack={() => setView({ name: 'runs' })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'ai' && <AiApps onAuthLost={onAuthLost} />}
          {view.name === 'changes' && <ChangeLog records={RECORDS} onOpen={setView} onAuthLost={onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}
