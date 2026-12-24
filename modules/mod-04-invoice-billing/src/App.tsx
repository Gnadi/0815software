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
import { Login } from './components/Login';
import { PaymentRunDetailView, PaymentRunsView } from './components/PaymentRunsView';
import { RecurringView } from './components/RecurringView';
import { AiApps } from './components/AiApps';
import { NotRunning, SignInAgain, useSession } from './session';
import { Draft } from './unsaved';
import { useView, type Screens } from './view';

export type View =
  | { name: 'invoices'; status?: string }
  | { name: 'invoice'; id: number }
  | { name: 'editor'; id: number | null }
  | { name: 'customers' }
  | { name: 'ledger'; id: number }
  | { name: 'bills' }
  | { name: 'creditors' }
  | { name: 'runs' }
  | { name: 'run'; id: number }
  | { name: 'incoming' }
  | { name: 'exports' }
  | { name: 'dunning' }
  | { name: 'recurring' }
  | { name: 'settings' }
  | { name: 'ai' };

const NAV: { view: View; label: string }[] = [
  { view: { name: 'invoices' }, label: 'Invoices' },
  { view: { name: 'customers' }, label: 'Customers' },
  // The same invoice every period, as drafts to check and send.
  { view: { name: 'recurring' }, label: 'Recurring' },
  // Money coming in. Present in every deployment: without a bank connection
  // the screen says so and points back at the invoice, which is where a
  // payment has always been recorded.
  { view: { name: 'incoming' }, label: 'Incoming payments' },
  // Money that should have come in: reminders, level by level.
  { view: { name: 'dunning' }, label: 'Dunning' },
  // Money going out. The same module, the other direction.
  { view: { name: 'bills' }, label: 'Bills' },
  { view: { name: 'runs' }, label: 'Payment runs' },
  { view: { name: 'creditors' }, label: 'Creditors' },
  // For the tax adviser: DATEV / BMD, and the e-invoicing self-check.
  { view: { name: 'exports' }, label: 'Exports' },
  // The admin's: the seller (letterhead, e-invoice data) and the DATEV / BMD settings.
  { view: { name: 'settings' }, label: 'Settings' },
  // Connect an AI assistant over MCP (server/mcp.ts).
  { view: { name: 'ai' }, label: 'AI apps' },
];

/**
 * The view a path asks for, or the invoice list when it asks for nothing.
 *
 * These are the destinations `server/summary.ts` puts in its `href`s and the
 * ones MOD-15 Workspace hands off into, so the two must agree — a summary
 * pointing at `/invoices?status=overdue` and an app that ignored the path
 * would "work" by silently landing everyone on the unfiltered list, which
 * looks like a dead link and reads like a bug in the shell.
 *
 * Read once on load; from then on the open screen stands behind the `#`
 * (src/view.ts).
 */
/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<View> = {
  invoices: ['status?'],
  invoice: ['id'],
  editor: ['id'],
  customers: [],
  ledger: ['id'],
  bills: [],
  creditors: [],
  runs: [],
  run: ['id'],
  incoming: [],
  exports: [],
  dunning: [],
  recurring: [],
  settings: [],
  ai: [],
};

export function initialView(path: string, search: string): View {
  const detail = /^\/invoices\/(\d+)$/.exec(path);
  if (detail) return { name: 'invoice', id: Number(detail[1]) };
  if (path === '/invoices/new') return { name: 'editor', id: null };
  if (path === '/invoices') {
    const status = new URLSearchParams(search).get('status');
    return { name: 'invoices', status: status ?? undefined };
  }
  const ledger = /^\/customers\/(\d+)$/.exec(path);
  if (ledger) return { name: 'ledger', id: Number(ledger[1]) };
  if (path === '/customers') return { name: 'customers' };
  const run = /^\/payment-runs\/(\d+)$/.exec(path);
  if (run) return { name: 'run', id: Number(run[1]) };
  if (path === '/incoming-payments') return { name: 'incoming' };
  if (path === '/payment-runs') return { name: 'runs' };
  if (path === '/bills') return { name: 'bills' };
  if (path === '/creditors') return { name: 'creditors' };
  if (path === '/exports') return { name: 'exports' };
  if (path === '/dunning') return { name: 'dunning' };
  if (path === '/recurring') return { name: 'recurring' };
  if (path === '/settings') return { name: 'settings' };
  return { name: 'invoices' };
}

export function App() {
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
            <span className="sidebar__num">MOD-04</span>
            <span>INVOICE &amp; BILLING</span>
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
            <BillsView onOpenRun={(id) => setView({ name: 'run', id })} onAuthLost={onAuthLost} />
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
        </main>
      </div>
    </AccessProvider>
  );
}
