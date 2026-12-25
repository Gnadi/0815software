import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { FieldError, OrderRow, OrderStatus } from '../../shared/types';
import { fmtRate, VAT_RATES } from '../../shared/vat';
import { Can } from '../access';
import { api, ApiError, fmtEur, parseEurToCents } from '../api';
import { parseDecimal } from '../numbers';
import { DecimalInput } from './DecimalInput';
import { Pager } from './Pager';
import { Draft } from '../unsaved';
import { fmtDate } from '../when';
import { t, tn } from '../i18n';

const PAGE_SIZE = 50;

/**
 * ORDERS — every order, and where its delivery stands.
 *
 * The status column is derived by the server from the delivery notes on every
 * load; nothing here is a stored "delivered" flag. New orders come from an
 * accepted offer (MOD-13) or are entered by hand.
 */

export const STATUS_LABEL: Record<OrderStatus, string> = {
  open: t('OPEN'),
  partially_delivered: t('PARTLY DELIVERED'),
  delivered: t('DELIVERED{#goods}'),
  cancelled: t('CANCELLED'),
};

/** The badge colours the shared stylesheet has: ordered → received. */
export const STATUS_BADGE: Record<OrderStatus, string> = {
  open: 'badge--ordered',
  partially_delivered: 'badge--partially_received',
  delivered: 'badge--received',
  cancelled: 'badge--draft',
};

interface Props {
  onOpen: (id: number) => void;
  onAuthLost: () => void;
}

export function OrdersView({ onOpen, onAuthLost }: Props) {
  const [orders, setOrders] = useState<OrderRow[] | null>(null);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<OrderStatus | ''>('');
  const [offerNumber, setOfferNumber] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');

  const handle = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Request failed'));
    },
    [onAuthLost],
  );

  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const page = await api.orders({ status: status || undefined, search: search || undefined }, { limit: PAGE_SIZE, offset }, signal);
        if (signal?.aborted) return;
        setOrders(page.orders);
        setTotal(page.total);
      } catch (err) {
        if (signal?.aborted) return;
        handle(err);
      }
    },
    [handle, search, status, offset],
  );

  // A new search or filter starts again at the first page.
  useEffect(() => setOffset(0), [search, status]);

  useEffect(() => {
    // Debounced, and the previous request aborted, so a fast typist neither
    // fires a query per keystroke nor sees an older answer land last.
    const controller = new AbortController();
    const timer = setTimeout(() => void load(controller.signal), 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [load]);

  async function importOffer(event: FormEvent) {
    event.preventDefault();
    setError('');
    try {
      const order = await api.importOffer(offerNumber.trim());
      setOfferNumber('');
      onOpen(order.id);
    } catch (err) {
      handle(err);
    }
  }

  if (creating) {
    return (
      <NewOrderForm
        onDone={(id) => {
          setCreating(false);
          if (id !== null) onOpen(id);
          else void load();
        }}
        onAuthLost={onAuthLost}
      />
    );
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ ORD.01 · SALES')}</div>
          <h1 className="resource__title">{t('Orders')}</h1>
          <p className="resource__desc">
            {t('Confirmed orders and their deliveries. An order is delivered in as many delivery notes as it takes — never more than was ordered — and each delivery note is billed on its own.')}
          </p>
        </div>
        <Can>
          <div className="resource__actions">
            <form className="toolbar" onSubmit={(e) => void importOffer(e)}>
              <input aria-label={t('Accepted offer number')}
                className="field__input"
                placeholder={t('Accepted offer no.')}
                value={offerNumber}
                onChange={(e) => setOfferNumber(e.target.value)}
              />
              <button className="btn btn--ghost" type="submit" disabled={offerNumber.trim() === ''}>
                {t('CONFIRM OFFER →')}
              </button>
            </form>
            <button className="btn btn--primary" onClick={() => setCreating(true)}>
              {t('+ NEW ORDER')}
            </button>
          </div>
        </Can>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <input aria-label={t('Search number or customer')} className="toolbar__search field__input" placeholder={t('Search number or customer')} value={search} onChange={(e) => setSearch(e.target.value)} />
        <select aria-label={t('Status')} className="field__input" value={status} onChange={(e) => setStatus(e.target.value as OrderStatus | '')}>
          <option value="">{t('All')}</option>
          {(Object.keys(STATUS_LABEL) as OrderStatus[]).map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </select>
        <span className="toolbar__count mono">{orders ? tn(total, '{n} ORDER', '{n} ORDERS') : '…'}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t('Order')}</th>
              <th>{t('Date')}</th>
              <th>{t('Customer')}</th>
              <th>{t('Status')}</th>
              <th className="table__num">{t('Delivery notes')}</th>
              <th className="table__num">{t('Gross')}</th>
            </tr>
          </thead>
          <tbody>
            {orders?.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={6}>
                  {t('NO ORDERS')}
                </td>
              </tr>
            )}
            {orders?.map((o) => (
              <tr key={o.id}>
                <td>
                  <button className="linklike mono" onClick={() => onOpen(o.id)}>
                    {o.number}
                  </button>
                </td>
                <td className="mono table__id">{fmtDate(o.order_date)}</td>
                <td>
                  {o.customer_name}
                  {o.customer_reference && <span className="table__id mono"> · {o.customer_reference}</span>}
                </td>
                <td>
                  <span className={`badge mono ${STATUS_BADGE[o.status]}`}>{STATUS_LABEL[o.status]}</span>
                </td>
                <td className="table__num mono">{o.delivery_note_count}</td>
                <td className="table__num mono">{fmtEur(o.totals.gross_cents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager offset={offset} limit={PAGE_SIZE} total={total} onOffset={setOffset} />
    </div>
  );
}

interface EditableLine {
  sku: string;
  description: string;
  quantity: string;
  unitPrice: string;
  discount: string;
  vatRate: string;
}

const EMPTY: EditableLine = { sku: '', description: '', quantity: '1', unitPrice: '', discount: '0', vatRate: '20' };

/** An order entered by hand — confirmed and numbered on save, its lines fixed after. */
function NewOrderForm({ onDone, onAuthLost }: { onDone: (id: number | null) => void; onAuthLost: () => void }) {
  const [name, setName] = useState('');
  const [contact, setContact] = useState('');
  const [email, setEmail] = useState('');
  const [vatId, setVatId] = useState('');
  const [address, setAddress] = useState('');
  const [reference, setReference] = useState('');
  const [note, setNote] = useState('');
  const [lines, setLines] = useState<EditableLine[]>([{ ...EMPTY }]);
  const [rates, setRates] = useState<{ rates: readonly number[]; standard: number }>({ rates: VAT_RATES, standard: 20 });
  useEffect(() => {
    // On failure every rate stays on offer; the server still refuses a wrong one.
    api.vatRates().then(
      (vat) => {
        setRates(vat);
        setLines((prev) => prev.map((l) => (l.description === '' && l.unitPrice === '' ? { ...l, vatRate: String(vat.standard) } : l)));
      },
      () => undefined,
    );
  }, []);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldError[]>([]);
  const [busy, setBusy] = useState(false);

  const setLine = (i: number, patch: Partial<EditableLine>) => setLines((prev) => prev.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setFieldErrors([]);
    try {
      const order = await api.createOrder({
        customer: { name, contact_person: contact, email, vat_id: vatId, address },
        customer_reference: reference,
        note,
        lines: lines.map((l) => ({
          description: l.description,
          quantity: parseDecimal(l.quantity) ?? NaN,
          unit_price_cents: parseEurToCents(l.unitPrice) ?? -1,
          discount_percent: parseDecimal(l.discount) ?? 0,
          vat_rate: Number(l.vatRate),
          sku: l.sku.trim() || undefined,
        })),
      });
      onDone(order.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthLost();
        return;
      }
      setError(err instanceof Error ? err.message : t('Request failed'));
      setFieldErrors(err instanceof ApiError ? err.details : []);
    } finally {
      setBusy(false);
    }
  }

  const field = (label: string, value: string, set: (v: string) => void, required = false) => (
    <label className="field">
      <span className="field__label mono">
        {label} {required && <span className="field__req">*</span>}
      </span>
      <input className="field__input" value={value} onChange={(e) => set(e.target.value)} />
    </label>
  );

  return (
    <div>
      <button className="backlink mono" onClick={() => onDone(null)}>
        {t('← ORDERS')}
      </button>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ ORD.01 · SALES')}</div>
          <h1 className="resource__title">{t('New order')}</h1>
          <p className="resource__desc">{t('Saving confirms it: the order gets its number, and its lines are what the customer ordered from then on.')}</p>
        </div>
      </div>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {fieldErrors.length > 0 && <div className="resource__error mono" role="alert">{fieldErrors.map((e) => `${e.field}: ${e.message}`).join(' · ')}</div>}
      <Draft>
        <form onSubmit={(e) => void submit(e)}>
          <div className="modal__fields">
            {field(t('CUSTOMER'), name, setName, true)}
            {field(t('CONTACT'), contact, setContact)}
            {field(t('EMAIL'), email, setEmail)}
            {field(t('VAT ID'), vatId, setVatId)}
            <label className="field">
              <span className="field__label mono">{t('ADDRESS (ONE LINE PER ROW)')}</span>
              <textarea className="field__input" rows={3} value={address} onChange={(e) => setAddress(e.target.value)} />
            </label>
            {field(t('THEIR ORDER NO'), reference, setReference)}
            {field(t('NOTE'), note, setNote)}
          </div>
          <div className="section-title mono">{t('LINES')}</div>
          {lines.map((line, i) => (
            <div key={i} className="po-line">
              <label className="field">
                <span className="field__label mono">
                  {t('{position} · DESCRIPTION', { position: i + 1 })} <span className="field__req">*</span>
                </span>
                <input className="field__input" value={line.description} onChange={(e) => setLine(i, { description: e.target.value })} />
              </label>
              <label className="field">
                <span className="field__label mono">{t('SKU')}</span>
                <input className="field__input" value={line.sku} placeholder="—" title={t('MOD-03 article number — empty for a service')} onChange={(e) => setLine(i, { sku: e.target.value })} />
              </label>
              <label className="field">
                <span className="field__label mono">{t('QTY')}</span>
                <DecimalInput required value={line.quantity} onText={(quantity) => setLine(i, { quantity })} />
              </label>
              <label className="field">
                <span className="field__label mono">{t('UNIT €')}</span>
                <DecimalInput money required placeholder="0,00" value={line.unitPrice} onText={(unitPrice) => setLine(i, { unitPrice })} />
              </label>
              <label className="field">
                <span className="field__label mono">{t('DISC %')}</span>
                <DecimalInput value={line.discount} onText={(discount) => setLine(i, { discount })} />
              </label>
              <label className="field">
                <span className="field__label mono">{t('VAT')}</span>
                <select className="field__input" value={line.vatRate} onChange={(e) => setLine(i, { vatRate: e.target.value })}>
                  {[...rates.rates].reverse().map((r) => (
                    <option key={r} value={r}>
                      {fmtRate(r)}%
                    </option>
                  ))}
                </select>
              </label>
              <button className="rowbtn rowbtn--danger mono po-line__remove" type="button" disabled={lines.length === 1} onClick={() => setLines(lines.filter((_, j) => j !== i))}>
                ✕
              </button>
            </div>
          ))}
          <button className="toolbar__clear mono" type="button" onClick={() => setLines([...lines, { ...EMPTY, vatRate: String(rates.standard) }])}>
            {t('+ ADD LINE')}
          </button>
          <div className="modal__actions">
            <button className="btn btn--ghost" type="button" onClick={() => onDone(null)}>
              {t('CANCEL')}
            </button>
            <button className="btn btn--primary" type="submit" disabled={busy}>
              {busy ? t('SAVING…') : t('CONFIRM ORDER →')}
            </button>
          </div>
        </form>
      </Draft>
    </div>
  );
}
