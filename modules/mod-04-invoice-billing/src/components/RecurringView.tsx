import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { computeTotals, LINE_ROUNDING } from '../../shared/money';
import { fmtRate, VAT_RATES, vatRatesFor } from '../../shared/vat';
import { DEFAULT_UNIT, UNIT_CODES, type UnitCode } from '../../shared/units';
import {
  RECURRING_INTERVALS,
  TAX_EXEMPTION_CATEGORIES,
  type FieldError,
  type RecurringInterval,
  type RecurringTemplate,
  type TaxExemptionCategory,
} from '../../shared/types';
import { Can, useCan } from '../access';
import { api, ApiError, type CustomerRow, type RecurringPayload } from '../api';
import { centsToInput, fmtDate, fmtEur, parseEurToCents } from '../format';
import { fieldName } from '../field-names';
import { decimalText, parseDecimal } from '../numbers';
import { UNIT_NAME } from '../units';
import { DecimalInput } from './DecimalInput';
import { Draft } from '../unsaved';
import { t, tn } from '../i18n';

/**
 * RECURRING — the same invoice every month, quarter or year.
 *
 * A template never sends anything: generating turns each period that has
 * begun into a DRAFT, which is checked and sent like any other. Which periods
 * are due is derived by the server on every load; what is stored is only the
 * template and which period produced which draft.
 */

interface Props {
  onOpenInvoice: (id: number) => void;
  onAuthLost: () => void;
}

const INTERVAL_LABEL: Record<RecurringInterval, string> = { monthly: t('Monthly'), quarterly: t('Quarterly'), yearly: t('Yearly') };

export function RecurringView({ onOpenInvoice, onAuthLost }: Props) {
  const [templates, setTemplates] = useState<RecurringTemplate[] | null>(null);
  const [editing, setEditing] = useState<RecurringTemplate | 'new' | null>(null);
  const [error, setError] = useState('');
  const [details, setDetails] = useState<FieldError[]>([]);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const canEdit = useCan('edit');

  const handle = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) {
        onAuthLost();
        return;
      }
      setError(err instanceof Error ? err.message : t('Request failed'));
      setDetails(err instanceof ApiError ? err.details : []);
    },
    [onAuthLost],
  );

  const load = useCallback(async () => {
    try {
      setTemplates((await api.recurring()).templates);
    } catch (err) {
      handle(err);
    }
  }, [handle]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(action: () => Promise<string>) {
    setBusy(true);
    setError('');
    setDetails([]);
    setNotice('');
    try {
      setNotice(await action());
      await load();
    } catch (err) {
      handle(err);
    } finally {
      setBusy(false);
    }
  }

  const drafts = (n: number) => tn(n, '{n} draft created', '{n} drafts created');
  const due = templates?.reduce((sum, template) => sum + template.due_periods, 0) ?? 0;

  if (editing !== null) {
    return (
      <TemplateForm
        template={editing === 'new' ? null : editing}
        onDone={() => {
          setEditing(null);
          void load();
        }}
        onAuthLost={onAuthLost}
      />
    );
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ INV.06 · BILLING')}</div>
          <h1 className="resource__title">{t('Recurring')}</h1>
          <p className="resource__desc">
            {t('Templates that become a draft for every period that has begun — at most one per period, however often you generate. Drafts are checked and sent like any other; editing a template changes future periods only.')}
          </p>
        </div>
        <div className="resource__actions">
          <Can>
            <button className="btn btn--ghost" onClick={() => setEditing('new')}>
              {t('+ NEW TEMPLATE')}
            </button>
          </Can>
          <Can level="manage">
            <button
              className="btn btn--primary"
              disabled={busy || due === 0}
              onClick={() => void act(async () => drafts((await api.recurringRun()).created.length))}
            >
              {t('GENERATE ALL — {count} DUE', { count: due })}
            </button>
          </Can>
        </div>
      </div>

      {error && (
        <div className="resource__error mono" role="alert">
          {error}
          {details.map((d) => (
            <div key={d.field + d.message}>
              {fieldName(d.field)}: {d.message}
            </div>
          ))}
        </div>
      )}
      {notice && <div className="totals__row mono">{notice}</div>}

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t('Template')}</th>
              <th>{t('Customer')}</th>
              <th>{t('Rhythm')}</th>
              <th className="table__num">{t('Net / period')}</th>
              <th>{t('Next period')}</th>
              <th>{t('Generated')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {templates?.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={7}>
                  {t('NO TEMPLATES YET')}
                </td>
              </tr>
            )}
            {templates?.map((row) => (
              <tr key={row.id}>
                <td>
                  {canEdit ? (
                    <button className="linklike" onClick={() => setEditing(row)}>
                      {row.name}
                    </button>
                  ) : (
                    row.name
                  )}
                  {!row.active && <span className="mono table__id"> {t('· PAUSED')}</span>}
                </td>
                <td>{row.customer_name}</td>
                <td className="mono">
                  {row.end_date
                    ? t('{rhythm} from {from} to {to}', { rhythm: INTERVAL_LABEL[row.interval], from: fmtDate(row.start_date), to: fmtDate(row.end_date) })
                    : t('{rhythm} from {from}', { rhythm: INTERVAL_LABEL[row.interval], from: fmtDate(row.start_date) })}
                </td>
                <td className="table__num mono">
                  {fmtEur(computeTotals(row.lines, LINE_ROUNDING).net_cents)}
                </td>
                <td className="mono">
                  {row.next_period_start === null ? '—' : fmtDate(row.next_period_start)}
                  {row.due_periods > 0 && ` · ${t('{count} DUE', { count: row.due_periods })}`}
                </td>
                <td>
                  {row.recent.length === 0
                    ? '—'
                    : row.recent.slice(0, 3).map((r) => (
                        <div key={r.period_start} className="mono">
                          {fmtDate(r.period_start)} ·{' '}
                          {r.invoice_id === null ? (
                            t('draft deleted')
                          ) : (
                            <button className="linklike mono" onClick={() => onOpenInvoice(r.invoice_id!)}>
                              {r.number ?? t('draft #{id}', { id: r.invoice_id })}
                            </button>
                          )}
                        </div>
                      ))}
                </td>
                <td className="table__rowactions">
                  {row.due_periods > 0 && (
                    <Can>
                      <button
                        className="rowbtn mono"
                        disabled={busy}
                        onClick={() => void act(async () => drafts((await api.generateRecurring(row.id)).created.length))}
                      >
                        {t('GENERATE')}
                      </button>
                    </Can>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

interface EditableLine {
  description: string;
  quantity: string;
  unit: UnitCode;
  unitPrice: string;
  vatRate: string;
}

/** Create or change a template — the schedule, plus the lines a draft gets. */
function TemplateForm({
  template,
  onDone,
  onAuthLost,
}: {
  template: RecurringTemplate | null;
  onDone: () => void;
  onAuthLost: () => void;
}) {
  const [customers, setCustomers] = useState<CustomerRow[]>([]);
  const [rates, setRates] = useState<readonly number[]>(VAT_RATES);
  const [name, setName] = useState(template?.name ?? '');
  const [customerId, setCustomerId] = useState(template ? String(template.customer_id) : '');
  const [interval, setRhythm] = useState<RecurringInterval>(template?.interval ?? 'monthly');
  const [startDate, setStartDate] = useState(template?.start_date ?? '');
  const [endDate, setEndDate] = useState(template?.end_date ?? '');
  const [active, setActive] = useState(template?.active ?? true);
  const [terms, setTerms] = useState(String(template?.payment_terms_days ?? 14));
  const [note, setNote] = useState(template?.note ?? '');
  const [buyerReference, setBuyerReference] = useState(template?.buyer_reference ?? '');
  const [exemption, setExemption] = useState(template?.tax_exemption_category ?? '');
  const [exemptionReason, setExemptionReason] = useState(template?.tax_exemption_reason ?? '');
  const [lines, setLines] = useState<EditableLine[]>(
    template?.lines.map((l) => ({
      description: l.description,
      quantity: decimalText(l.quantity),
      unit: l.unit,
      unitPrice: centsToInput(l.unit_price_cents),
      vatRate: String(l.vat_rate),
    })) ?? [{ description: '', quantity: '1', unit: DEFAULT_UNIT, unitPrice: '', vatRate: '20' }],
  );
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldError[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const { customers: list } = await api.customers();
        setCustomers(list);
        setCustomerId((c) => c || String(list[0]?.id ?? ''));
        const config = await api.einvoiceConfig().catch(() => null);
        if (config?.seller.country) setRates(vatRatesFor(config.seller.country));
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) onAuthLost();
        else setError(err instanceof Error ? err.message : t('Failed to load'));
      }
    })();
  }, [onAuthLost]);

  const setLine = (i: number, patch: Partial<EditableLine>) =>
    setLines((prev) => prev.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    setFieldErrors([]);
    try {
      await action();
      onDone();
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

  function submit(event: FormEvent) {
    event.preventDefault();
    const payload: RecurringPayload = {
      name,
      customer_id: Number(customerId),
      interval,
      start_date: startDate,
      end_date: endDate || null,
      active,
      payment_terms_days: Number(terms),
      note: note.trim() || null,
      buyer_reference: buyerReference.trim() || null,
      tax_exemption_category: (exemption || null) as TaxExemptionCategory | null,
      tax_exemption_reason: exemptionReason.trim() || null,
      lines: lines.map((l) => ({
        description: l.description,
        quantity: parseDecimal(l.quantity) ?? NaN,
        unit: l.unit,
        unit_price_cents: parseEurToCents(l.unitPrice) ?? -1,
        vat_rate: Number(l.vatRate),
      })),
    };
    void run(() => (template === null ? api.createRecurring(payload) : api.updateRecurring(template.id, payload)));
  }

  return (
    <div>
      <button className="backlink mono" onClick={onDone}>
        {t('← BACK')}
      </button>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ INV.06 · BILLING')}</div>
          <h1 className="resource__title">{template === null ? t('New recurring invoice') : template.name}</h1>
          <p className="resource__desc">
            {t('Each period becomes a draft dated to the period\'s first day, with the service period in its note. The start date is fixed once a period has been generated.')}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {fieldErrors.length > 0 && (
        <div className="resource__error mono" role="alert">{fieldErrors.map((e) => `${fieldName(e.field)}: ${e.message}`).join(' · ')}</div>
      )}

      <Draft>
        <form className="editor" onSubmit={submit}>
          <div className="editor__meta">
            <label className="field editor__note">
              <span className="field__label mono">
                {t('NAME')} <span className="field__req">*</span>
              </span>
              <input className="field__input" value={name} placeholder={t('e.g. Wartungsvertrag Kunde GmbH')} onChange={(e) => setName(e.target.value)} />
            </label>
            <label className="field">
              <span className="field__label mono">
                {t('CUSTOMER')} <span className="field__req">*</span>
              </span>
              <select className="field__input" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
                {customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field__label mono">{t('RHYTHM')}</span>
              <select className="field__input" value={interval} onChange={(e) => setRhythm(e.target.value as RecurringInterval)}>
                {RECURRING_INTERVALS.map((i) => (
                  <option key={i} value={i}>
                    {INTERVAL_LABEL[i]}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field__label mono">
                {t('FIRST PERIOD STARTS')} <span className="field__req">*</span>
              </span>
              <input className="field__input" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
            </label>
            <label className="field">
              <span className="field__label mono">{t('LAST PERIOD STARTS BY')}</span>
              <input className="field__input" type="date" value={endDate} title={t('Empty → open-ended')} onChange={(e) => setEndDate(e.target.value)} />
            </label>
            <label className="field">
              <span className="field__label mono">{t('PAYMENT TERMS (DAYS)')}</span>
              <input className="field__input" type="number" min="0" max="365" value={terms} onChange={(e) => setTerms(e.target.value)} />
            </label>
            <label className="field">
              <span className="field__label mono">{t('ACTIVE')}</span>
              <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
            </label>
            <label className="field editor__note">
              <span className="field__label mono">{t('NOTE')}</span>
              <input className="field__input" value={note} onChange={(e) => setNote(e.target.value)} />
            </label>
            <label className="field editor__note">
              <span className="field__label mono">{t('BUYER REFERENCE · LEITWEG-ID')}</span>
              <input className="field__input" value={buyerReference} placeholder={t('Empty → the customer\'s default')} onChange={(e) => setBuyerReference(e.target.value)} />
            </label>
          </div>

          <div className="section-title mono">{t('LINE ITEMS')}</div>
          {lines.map((line, i) => (
            <div key={i} className="inv-line">
              <label className="field">
                <span className="field__label mono">
                  {t('{number} · DESCRIPTION', { number: i + 1 })} <span className="field__req">*</span>
                </span>
                <input className="field__input" value={line.description} onChange={(e) => setLine(i, { description: e.target.value })} />
              </label>
              <label className="field">
                <span className="field__label mono">{t('QTY')}</span>
                <DecimalInput required value={line.quantity} onText={(quantity) => setLine(i, { quantity })} />
              </label>
              <label className="field">
                <span className="field__label mono">{t('UNIT')}</span>
                <select className="field__input" value={line.unit} onChange={(e) => setLine(i, { unit: e.target.value as UnitCode })}>
                  {UNIT_CODES.map((code) => (
                    <option key={code} value={code}>
                      {UNIT_NAME[code]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span className="field__label mono">{t('UNIT PRICE €')}</span>
                <DecimalInput money required placeholder="0,00" value={line.unitPrice} onText={(unitPrice) => setLine(i, { unitPrice })} />
              </label>
              <label className="field">
                <span className="field__label mono">{t('VAT')}</span>
                <select className="field__input" value={line.vatRate} onChange={(e) => setLine(i, { vatRate: e.target.value })}>
                  {(rates.includes(Number(line.vatRate)) ? rates : [...rates, Number(line.vatRate)]).map((r) => (
                    <option key={r} value={r}>
                      {t('{rate}%', { rate: fmtRate(r) })}
                    </option>
                  ))}
                </select>
              </label>
              <button
                className="rowbtn rowbtn--danger mono inv-line__remove"
                type="button"
                disabled={lines.length === 1}
                onClick={() => setLines(lines.filter((_, j) => j !== i))}
              >
                ✕
              </button>
            </div>
          ))}
          <button
            className="toolbar__clear mono"
            type="button"
            onClick={() => setLines([...lines, { description: '', quantity: '1', unit: DEFAULT_UNIT, unitPrice: '', vatRate: String(Math.max(...rates)) }])}
          >
            {t('+ ADD LINE')}
          </button>

          {lines.some((l) => Number(l.vatRate) === 0) && (
            <div className="editor__meta">
              <label className="field">
                <span className="field__label mono">{t('WHY 0 % VAT')}</span>
                <select className="field__input" value={exemption} onChange={(e) => setExemption(e.target.value)}>
                  <option value="">{t('— choose (required for an e-invoice) —')}</option>
                  {TAX_EXEMPTION_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field editor__note">
                <span className="field__label mono">{t('EXEMPTION TEXT ON THE INVOICE')}</span>
                <input className="field__input" value={exemptionReason} onChange={(e) => setExemptionReason(e.target.value)} />
              </label>
            </div>
          )}

          <div className="editor__actions">
            {template !== null && template.recent.length === 0 && (
              <button
                className="btn btn--ghost"
                type="button"
                disabled={busy}
                onClick={() => {
                  if (window.confirm(t('Delete this template? It has not billed anything yet, and from now on it will not.'))) void run(() => api.deleteRecurring(template.id));
                }}
              >
                {t('DELETE')}
              </button>
            )}
            <button className="btn btn--ghost" type="button" onClick={onDone}>
              {t('CANCEL')}
            </button>
            <button className="btn btn--primary" type="submit" disabled={busy}>
              {busy ? t('SAVING…') : t('SAVE TEMPLATE →')}
            </button>
          </div>
        </form>
      </Draft>
    </div>
  );
}
