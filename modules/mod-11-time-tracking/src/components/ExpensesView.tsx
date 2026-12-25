import { useCallback, useEffect, useState } from 'react';
import type { ExpenseMileage, ExpenseReceipt, ExpenseTrip } from '../../shared/expense-types';
import { api, ApiError, timer } from '../api';
import { useCan } from '../access';
import { listOutbox, type OutboxItem } from '../pwa/outbox';
import { flush } from '../pwa/sync';
import { BankAccountPanel } from './expenses/BankAccountPanel';
import { DriveForm, ReceiptForm, TripForm, type Reference } from './expenses/CaptureForms';
import { ClaimsPanel } from './expenses/ClaimsPanel';
import { ExpenseSettingsPanel } from './expenses/ExpenseSettingsPanel';
import { ItemsPanel } from './expenses/ItemsPanel';
import { t, tn } from '../i18n';

/**
 * Expenses: capture on the way (also offline), claim, and — for the office —
 * decide and pay. Server-side rules: server/expenses.ts.
 *
 * What the app needs to work without a connection is kept on the device:
 * the rates and the per diem mode (no one's data — the law and the office's
 * settings), and the captures waiting to be sent (src/pwa/outbox.ts).
 */

type Tab = 'capture' | 'open' | 'claims' | 'office' | 'settings' | 'account';
type Capture = 'receipt' | 'trip' | 'drive';

const REFERENCE_KEY = 'mod11.reference';

function cachedReference(): Reference {
  try {
    const raw = localStorage.getItem(REFERENCE_KEY);
    if (raw) return JSON.parse(raw) as Reference;
  } catch {
    /* nothing cached yet */
  }
  return { mode: '24h', tz: 'Europe/Vienna', rates: null };
}

interface Props {
  /** From a link: the desk a claim lies on, and the claim. */
  link?: { tab?: string; claim?: number };
  username: string;
  ownEmployeeId: number | null;
  onAuthLost: () => void;
}

export function ExpensesView({ link, username, ownEmployeeId, onAuthLost }: Props) {
  const canManage = useCan('manage');
  const canEdit = useCan('edit');
  const [tab, setTab] = useState<Tab>(
    link?.tab === 'office' && canManage ? 'office' : link?.tab === 'claims' && ownEmployeeId !== null ? 'claims' : canEdit && ownEmployeeId !== null ? 'capture' : canManage ? 'office' : 'claims',
  );
  const [kind, setKind] = useState<Capture>('receipt');
  const [reference, setReference] = useState<Reference>(cachedReference);
  const [online, setOnline] = useState(navigator.onLine);
  const [waiting, setWaiting] = useState<OutboxItem[]>([]);
  const [trips, setTrips] = useState<ExpenseTrip[]>([]);
  const [mileage, setMileage] = useState<ExpenseMileage[]>([]);
  const [receipts, setReceipts] = useState<ExpenseReceipt[]>([]);
  const [message, setMessage] = useState('');
  // Open items beyond the first page of one kind: said, never silently dropped.
  const [beyond, setBeyond] = useState(0);
  const [error, setError] = useState('');

  const handle = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else if (!(err instanceof TypeError)) setError(err instanceof Error ? err.message : t('Failed'));
    },
    [onAuthLost],
  );

  const loadItems = useCallback(async () => {
    setWaiting(await listOutbox(username).catch(() => []));
    if (ownEmployeeId === null || !navigator.onLine) return;
    try {
      const q = { employee_id: ownEmployeeId, open: true };
      const [trip, m, r] = await Promise.all([api.trips(q), api.mileage(q), api.receipts(q)]);
      setTrips(trip.trips);
      setMileage(m.mileage);
      setReceipts(r.receipts);
      setBeyond(trip.total - trip.trips.length + (m.total - m.mileage.length) + (r.total - r.receipts.length));
      setError('');
    } catch (err) {
      handle(err);
    }
  }, [username, ownEmployeeId, handle]);

  const loadReference = useCallback(async () => {
    try {
      const [settings, clock, rates] = await Promise.all([api.expenseSettings(), timer.settings(), api.ratesInForce()]);
      const next: Reference = { mode: settings.settings.per_diem_mode, tz: clock.settings.timezone, rates };
      setReference(next);
      localStorage.setItem(REFERENCE_KEY, JSON.stringify(next));
    } catch (err) {
      handle(err);
    }
  }, [handle]);

  const sendWaiting = useCallback(async () => {
    const result = await flush(username);
    if (result.stopped === 'signed-out') onAuthLost();
    if (result.sent > 0) setMessage(tn(result.sent, '{n} capture from this device sent', '{n} captures from this device sent'));
    await loadItems();
  }, [username, onAuthLost, loadItems]);

  useEffect(() => {
    void loadReference();
    void sendWaiting();
    const up = () => {
      setOnline(true);
      void sendWaiting();
    };
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
    };
  }, [loadReference, sendWaiting]);

  // A capture that waits is tried again every minute while the app is open.
  useEffect(() => {
    if (waiting.length === 0) return;
    const again = window.setInterval(() => void sendWaiting(), 60_000);
    return () => window.clearInterval(again);
  }, [waiting.length, sendWaiting]);

  const saved = useCallback(
    (m?: string) => {
      if (m) setMessage(m);
      void loadItems();
    },
    [loadItems],
  );

  const tabs: { id: Tab; label: string; show: boolean }[] = [
    { id: 'capture', label: t('Capture'), show: canEdit && ownEmployeeId !== null },
    { id: 'open', label: waiting.length ? t('Open · {count} waiting', { count: waiting.length }) : t('Open{#items not claimed yet}'), show: ownEmployeeId !== null },
    { id: 'claims', label: t('My claims'), show: ownEmployeeId !== null },
    { id: 'office', label: t('Decide & pay'), show: canManage },
    { id: 'settings', label: t('Settings & rates'), show: canManage },
    { id: 'account', label: t('Bank account'), show: canEdit && ownEmployeeId !== null },
  ];
  const formProps = { owner: username, reference, openTrips: trips, onSaved: saved, onAuthLost };

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ T.11 · EXPENSES')}</div>
          <h1 className="resource__title">{t('Expenses')}</h1>
          <p className="resource__desc">{t('Trips, mileage and receipts — captured on the way, also offline; per diem and mileage under Austrian law.')}</p>
        </div>
      </div>

      {!online && <div className="lockbar mono">{t('OFFLINE — CAPTURES ARE KEPT ON THIS DEVICE AND SENT WHEN THE CONNECTION IS BACK')}</div>}
      {ownEmployeeId === null && !canManage && <div className="resource__error mono" role="alert">{t('No employee record carries {username} — ask a manager to add your email to it.', { username })}</div>}

      <div className="tabs">
        {tabs
          .filter((entry) => entry.show)
          .map(({ id, label }) => (
            <button key={id} type="button" className={`tab mono ${tab === id ? 'is-active' : ''}`} onClick={() => setTab(id)}>
              {label.toUpperCase()}
            </button>
          ))}
      </div>

      {beyond > 0 && <div className="resource__error mono" role="alert">{tn(beyond, '{n} more open item not shown — claim these first.', '{n} more open items not shown — claim these first.')}</div>}
      {message && (
        <div className="lockbar mono" role="status">
          {message}{' '}
          <button type="button" className="rowbtn" onClick={() => setMessage('')}>
            {t('OK')}
          </button>
        </div>
      )}
      {error && <div className="resource__error mono" role="alert">{error}</div>}

      {tab === 'capture' && (
        <>
          <div className="segmented">
            {(['receipt', 'trip', 'drive'] as const).map((k) => (
              <button key={k} type="button" className={`toggle mono ${kind === k ? 'is-on' : ''}`} onClick={() => setKind(k)}>
                {k === 'receipt' ? t('RECEIPT{#bill of an expense}') : k === 'trip' ? t('TRIP (PER DIEM)') : t('DRIVE (MILEAGE)')}
              </button>
            ))}
          </div>
          {kind === 'receipt' && <ReceiptForm {...formProps} />}
          {kind === 'trip' && <TripForm {...formProps} />}
          {kind === 'drive' && <DriveForm {...formProps} />}
        </>
      )}
      {tab === 'open' && (
        <ItemsPanel trips={trips} mileage={mileage} receipts={receipts} waiting={waiting} online={online} onChanged={saved} onSendNow={() => void sendWaiting()} onAuthLost={onAuthLost} />
      )}
      {tab === 'claims' && <ClaimsPanel scope="mine" openId={link?.claim} onAuthLost={onAuthLost} />}
      {tab === 'office' && <ClaimsPanel scope="office" openId={link?.claim} onAuthLost={onAuthLost} />}
      {tab === 'settings' && <ExpenseSettingsPanel onAuthLost={onAuthLost} />}
      {tab === 'account' && <BankAccountPanel onAuthLost={onAuthLost} />}
    </div>
  );
}
