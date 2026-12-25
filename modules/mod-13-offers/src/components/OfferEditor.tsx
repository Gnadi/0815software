import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { computeTotals, type LineAmounts } from '../../shared/money';
import { fmtRate, VAT_RATES } from '../../shared/vat';
import type { FieldError } from '../../shared/types';
import { api, ApiError, type CustomerRow } from '../api';
import { centsToInput, fmtEur, parseEurToCents } from '../format';
import { decimalText, parseDecimal } from '../numbers';
import { DecimalInput } from './DecimalInput';
import { t } from '../i18n';

interface Props {
  /** null → create a new draft; number → edit an existing draft. */
  id: number | null;
  onDone: (id: number | null) => void;
  onAuthLost: () => void;
}

interface EditableLine {
  description: string;
  quantity: string;
  unitPrice: string; // EUR text, e.g. "12,50"
  vatRate: string;
  discount: string; // percent text
}

const EMPTY_LINE: EditableLine = { description: '', quantity: '1', unitPrice: '', vatRate: '20', discount: '0' };

function parsedLines(lines: EditableLine[]): LineAmounts[] {
  return lines.map((l) => ({
    quantity: parseDecimal(l.quantity) ?? 0,
    unit_price_cents: parseEurToCents(l.unitPrice) ?? 0,
    vat_rate: Number(l.vatRate),
    discount_percent: parseDecimal(l.discount) ?? 0,
  }));
}

export function OfferEditor({ id, onDone, onAuthLost }: Props) {
  const [customers, setCustomers] = useState<CustomerRow[]>([]);
  const [customerId, setCustomerId] = useState('');
  const [title, setTitle] = useState('');
  const [validUntil, setValidUntil] = useState('');
  const [intro, setIntro] = useState('');
  const [terms, setTerms] = useState('');
  const [lines, setLines] = useState<EditableLine[]>([{ ...EMPTY_LINE }]);
  const [rates, setRates] = useState<{ rates: readonly number[]; standard: number }>({ rates: VAT_RATES, standard: 20 });
  const [loaded, setLoaded] = useState(id === null);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldError[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [{ customers: list }, vat] = await Promise.all([api.customers(), api.vatRates()]);
      setRates(vat);
      if (id === null) {
        setLines((prev) => prev.map((l) => (l.description === '' && l.unitPrice === '' ? { ...l, vatRate: String(vat.standard) } : l)));
      }
      setCustomers(list);
      setCustomerId((c) => c || String(list[0]?.id ?? ''));
      if (id !== null) {
        const detail = await api.offerDetail(id);
        setCustomerId(String(detail.customer_id));
        setTitle(detail.title);
        setValidUntil(detail.valid_until ?? '');
        setIntro(detail.intro ?? '');
        setTerms(detail.terms ?? '');
        setLines(
          detail.lines.map((l) => ({
            description: l.description,
            quantity: decimalText(l.quantity),
            unitPrice: centsToInput(l.unit_price_cents),
            vatRate: String(l.vat_rate),
            discount: decimalText(l.discount_percent),
          })),
        );
        setLoaded(true);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load'));
    }
  }, [id, onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  const totals = useMemo(() => computeTotals(parsedLines(lines)), [lines]);

  function setLine(i: number, patch: Partial<EditableLine>) {
    setLines((prev) => prev.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setFieldErrors([]);
    try {
      const payload = {
        customer_id: Number(customerId),
        title,
        valid_until: validUntil || null,
        intro: intro.trim() || null,
        terms: terms.trim() || null,
        lines: lines.map((l) => ({
          description: l.description,
          quantity: parseDecimal(l.quantity) ?? NaN,
          unit_price_cents: parseEurToCents(l.unitPrice) ?? -1,
          vat_rate: Number(l.vatRate),
          discount_percent: parseDecimal(l.discount) ?? 0,
        })),
      };
      const saved = id === null ? await api.createDraft(payload) : await api.updateDraft(id, payload);
      onDone(saved.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthLost();
        return;
      }
      if (err instanceof ApiError) {
        setError(err.message);
        setFieldErrors(err.details);
      } else {
        setError(t('Request failed'));
      }
    } finally {
      setBusy(false);
    }
  }

  if (!loaded && !error) return <div className="boot mono">{t('LOADING…')}</div>;

  return (
    <div>
      <button className="backlink mono" onClick={() => onDone(id)}>
        {t('← BACK')}
      </button>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ OFF.01 · SALES')}</div>
          <h1 className="resource__title">{id === null ? t('New offer') : t('Edit draft #{id}', { id })}</h1>
          <p className="resource__desc">{t('Drafts have no number — one is assigned when you send the offer.')}</p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {fieldErrors.length > 0 && (
        <div className="resource__error mono" role="alert">
          {fieldErrors.map((e) => `${e.field}: ${e.message}`).join(' · ')}
        </div>
      )}

      <form className="editor" onSubmit={(e) => void submit(e)}>
        <div className="editor__meta">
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
            <span className="field__label mono">{t('VALID UNTIL')}</span>
            <input
              className="field__input"
              type="date"
              value={validUntil}
              onChange={(e) => setValidUntil(e.target.value)}
            />
          </label>
          <label className="field editor__wide">
            <span className="field__label mono">
              {t('TITLE')} <span className="field__req">*</span>
            </span>
            <input className="field__input" value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className="field editor__wide">
            <span className="field__label mono">{t('INTRODUCTION')}</span>
            <textarea className="field__input" rows={2} value={intro} onChange={(e) => setIntro(e.target.value)} />
          </label>
          <label className="field editor__wide">
            <span className="field__label mono">{t('TERMS')}</span>
            <textarea className="field__input" rows={2} value={terms} onChange={(e) => setTerms(e.target.value)} />
          </label>
        </div>

        <div className="section-title mono">{t('LINE ITEMS')}</div>
        {lines.map((line, i) => (
          <div key={i} className="off-line">
            <label className="field">
              <span className="field__label mono">
                {t('{position} · DESCRIPTION', { position: i + 1 })} <span className="field__req">*</span>
              </span>
              <input
                className="field__input"
                value={line.description}
                onChange={(e) => setLine(i, { description: e.target.value })}
              />
            </label>
            <label className="field">
              <span className="field__label mono">{t('QTY')}</span>
              <DecimalInput required value={line.quantity} onText={(quantity) => setLine(i, { quantity })} />
            </label>
            <label className="field">
              <span className="field__label mono">{t('UNIT PRICE €')}</span>
              <DecimalInput money required placeholder="0,00" value={line.unitPrice} onText={(unitPrice) => setLine(i, { unitPrice })} />
            </label>
            <label className="field">
              <span className="field__label mono">{t('DISC %')}</span>
              <DecimalInput value={line.discount} onText={(discount) => setLine(i, { discount })} />
            </label>
            <label className="field">
              <span className="field__label mono">{t('VAT')}</span>
              <select className="field__input" value={line.vatRate} onChange={(e) => setLine(i, { vatRate: e.target.value })}>
                {(rates.rates.includes(Number(line.vatRate)) ? rates.rates : [...rates.rates, Number(line.vatRate)]).map((r) => (
                  <option key={r} value={r}>
                    {fmtRate(r)}%
                  </option>
                ))}
              </select>
            </label>
            <button
              className="rowbtn rowbtn--danger mono off-line__remove"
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
          onClick={() => setLines([...lines, { ...EMPTY_LINE, vatRate: String(rates.standard) }])}
        >
          {t('+ ADD LINE')}
        </button>

        <div className="totals">
          {totals.discount_cents > 0 && (
            <>
              <div className="totals__row mono">
                <span>{t('SUBTOTAL')}</span>
                <span className="table__num">{fmtEur(totals.net_cents + totals.discount_cents)}</span>
              </div>
              <div className="totals__row totals__row--discount mono">
                <span>{t('LINE DISCOUNTS')}</span>
                <span className="table__num">{fmtEur(-totals.discount_cents)}</span>
              </div>
            </>
          )}
          <div className="totals__row mono">
            <span>{t('NET')}</span>
            <span className="table__num">{fmtEur(totals.net_cents)}</span>
          </div>
          {totals.by_rate
            .filter((r) => r.rate > 0)
            .map((r) => (
              <div key={r.rate} className="totals__row mono">
                <span>
                  {t('VAT {rate}% OF {amount}', { rate: fmtRate(r.rate), amount: fmtEur(r.base_cents) })}
                </span>
                <span className="table__num">{fmtEur(r.vat_cents)}</span>
              </div>
            ))}
          <div className="totals__row totals__row--gross mono">
            <span>{t('GROSS')}</span>
            <span className="table__num">{fmtEur(totals.gross_cents)}</span>
          </div>
        </div>

        <div className="editor__actions">
          <button className="btn btn--ghost" type="button" onClick={() => onDone(id)}>
            {t('CANCEL')}
          </button>
          <button className="btn btn--primary" type="submit" disabled={busy}>
            {busy ? t('SAVING…') : id === null ? t('CREATE DRAFT →') : t('SAVE DRAFT →')}
          </button>
        </div>
      </form>
    </div>
  );
}
