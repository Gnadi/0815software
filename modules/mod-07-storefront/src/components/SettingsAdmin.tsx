import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ShopSettings } from '../../shared/types';
import type { ShippingRate } from '../../shared/money';
import { centsToInput, parseEurToCents } from '../numbers';
import { DecimalInput } from './DecimalInput';
import { EraseCustomer } from './EraseCustomer';
import { admin, ApiError, type SettingsView } from '../api';
import { fmtDateTime } from '../format';
import { t } from '../i18n';

type TextField = Exclude<keyof ShopSettings, 'audience' | keyof ShippingRate>;

const SELLER: [TextField, string, number][] = [
  ['seller_name', t('COMPANY'), 1],
  ['seller_address', t('ADDRESS'), 3],
  ['seller_email', t('EMAIL'), 1],
  ['seller_phone', t('PHONE'), 1],
  ['seller_vat_id', t('VAT ID'), 1],
  ['seller_register', t('COMPANY REGISTER (NUMBER, COURT)'), 1],
  ['seller_more', t('FURTHER IMPRINT DETAILS (MANAGEMENT, AUTHORITY, CHAMBER)'), 3],
];
const TEXTS: [TextField, string, number][] = [
  ['terms', t('TERMS{#shop}'), 8],
  ['privacy', t('PRIVACY'), 8],
  ['shipping_note', t('SHIPPING COSTS, DELIVERY AREA AND TIME'), 3],
  ['withdrawal', t('RIGHT OF WITHDRAWAL (CONSUMERS)'), 8],
];

export function SettingsAdmin({ onAuthLost }: { onAuthLost: () => void }) {
  const [view, setView] = useState<SettingsView | null>(null);
  const [form, setForm] = useState<ShopSettings | null>(null);
  // As typed; cents only when it is saved.
  const [shipping, setShipping] = useState('');
  const [freeFrom, setFreeFrom] = useState('');
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  const fail = useCallback(
    (err: unknown, message: string) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else {
        setError(err instanceof ApiError ? err.message : message);
        setFieldErrors(err instanceof ApiError ? Object.fromEntries(err.details.map((d) => [d.field, d.message])) : {});
      }
    },
    [onAuthLost],
  );

  const show = useCallback((v: SettingsView) => {
    setView(v);
    setForm(v.settings);
    setShipping(centsToInput(v.settings.shipping_cents));
    setFreeFrom(v.settings.free_shipping_from_cents === null ? '' : centsToInput(v.settings.free_shipping_from_cents));
  }, []);

  useEffect(() => {
    admin
      .settings()
      .then(show)
      .catch((err: unknown) => fail(err, t('Could not load the settings')));
  }, [fail, show]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!form) return;
    setBusy(true);
    setError('');
    setFieldErrors({});
    setSaved(false);
    try {
      show(
        await admin.saveSettings({
          ...form,
          shipping_cents: shipping.trim() === '' ? 0 : parseEurToCents(shipping)!,
          free_shipping_from_cents: freeFrom.trim() === '' ? null : parseEurToCents(freeFrom),
        }),
      );
      setSaved(true);
    } catch (err) {
      fail(err, t('Could not save'));
    } finally {
      setBusy(false);
    }
  }

  const input = ([field, label, rows]: [TextField, string, number]) => (
    <label className="field" key={field}>
      <span className="field__label mono">
        {label}
        {view?.missing.includes(field) && <span className="field__req"> {t('— MISSING')}</span>}
      </span>
      {rows === 1 ? (
        <input className="field__input" value={form![field]} onChange={(e) => setForm({ ...form!, [field]: e.target.value })} />
      ) : (
        <textarea className="field__input" rows={rows} value={form![field]} onChange={(e) => setForm({ ...form!, [field]: e.target.value })} />
      )}
      {fieldErrors[field] && <span className="field__error mono" role="alert">{fieldErrors[field]}</span>}
    </label>
  );

  return (
    <section>
      <div className="resource__head">
        <div>
          <p className="resource__eyebrow mono">{t('SHOP SETTINGS')}</p>
          <h1 className="resource__title">{t('Who sells here, and to whom')}</h1>
          <p className="resource__desc">
            {t('These stand on the shop’s pages and in the confirmation mail. What your business has to state is for you and your lawyer to decide; the shop only shows it and says which usual parts are blank.')}
          </p>
          {view?.updated_at && <p className="resource__desc">{t('Last saved {updated_at} by {updated_by}.', { updated_at: fmtDateTime(view.updated_at), updated_by: view.updated_by })}</p>}
        </div>
      </div>
      {view && !view.mail && (
        <p className="resource__error mono" role="alert">
          {t('NO MAILS GO OUT: SET UP PS-03 (NOTIFICATION_URL) — CONSUMERS ARE OWED A CONFIRMATION AND A WITHDRAWAL RECEIPT BY MAIL.')}
        </p>
      )}
      {form && (
        <form className="checkout checkout--wide" onSubmit={(e) => void submit(e)}>
          <fieldset className="choice">
            <legend className="field__label mono">{t('WHO MAY ORDER')}</legend>
            <label className="choice__item">
              <input type="radio" name="audience" checked={form.audience === 'business'} onChange={() => setForm({ ...form, audience: 'business' })} />
              <span>{t('Businesses only — every buyer names a company and confirms ordering for it')}</span>
            </label>
            <label className="choice__item">
              <input type="radio" name="audience" checked={form.audience === 'everyone'} onChange={() => setForm({ ...form, audience: 'everyone' })} />
              <span>{t('Everyone, consumers included — needs every field below that is marked as missing')}</span>
            </label>
          </fieldset>
          <h2 className="section-title mono">{t('SELLER (IMPRINT)')}</h2>
          {SELLER.map(input)}
          <h2 className="section-title mono">{t('SHIPPING COSTS')}</h2>
          <p className="checkout__line">
            {t('One amount for every order, VAT included. It stands beside the prices, in the cart and in the total. Leave it at 0 if shipping is part of your prices.')}
          </p>
          <label className="field">
            <span className="field__label mono">{t('SHIPPING PER ORDER (€)')}</span>
            <DecimalInput money value={shipping} onText={setShipping} />
            {fieldErrors.shipping_cents && <span className="field__error mono" role="alert">{fieldErrors.shipping_cents}</span>}
          </label>
          <label className="field">
            <span className="field__label mono">{t('FREE FROM A GOODS VALUE OF (€, EMPTY: NEVER)')}</span>
            <DecimalInput money value={freeFrom} onText={setFreeFrom} />
            {fieldErrors.free_shipping_from_cents && <span className="field__error mono" role="alert">{fieldErrors.free_shipping_from_cents}</span>}
          </label>
          <h2 className="section-title mono">{t('TEXTS')}</h2>
          <p className="checkout__line">
            {t('Paste the text itself, or only the address (https://…) of a page that has it. For consumers paste the text: the confirmation mail has to carry it, and a link does not. The shipping text says where you deliver and how long it takes; the costs above are shown beside it.')}
          </p>
          <p className="checkout__line">
            {t('If consumers may order, your withdrawal text has to say that they can also withdraw online, and where: {origin}/withdraw. And they must be shown the EU’s harmonised notice on the statutory guarantee (since 27 September 2026) — this shop does not draw it; put it on your terms page.', { origin: window.location.origin })}
          </p>
          {TEXTS.map(input)}
          {error && <div className="resource__error mono" role="alert">{error}</div>}
          <div className="cart__actions">
            <button className="btn btn--primary" type="submit" disabled={busy}>{busy ? t('SAVING…') : t('SAVE')}</button>
            {saved && <span className="checkout__note mono" role="status">{t('SAVED')}</span>}
          </div>
        </form>
      )}
      <EraseCustomer label={t('EMAIL ADDRESS THE PERSON ORDERED WITH')} run={admin.erase} />
    </section>
  );
}
