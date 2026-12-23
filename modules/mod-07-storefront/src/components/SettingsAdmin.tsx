import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ShopSettings } from '../../shared/types';
import { admin, ApiError, type SettingsView } from '../api';
import { fmtDateTime } from '../format';

type TextField = Exclude<keyof ShopSettings, 'audience'>;

const SELLER: [TextField, string, number][] = [
  ['seller_name', 'COMPANY', 1],
  ['seller_address', 'ADDRESS', 3],
  ['seller_email', 'EMAIL', 1],
  ['seller_phone', 'PHONE', 1],
  ['seller_vat_id', 'VAT ID', 1],
  ['seller_register', 'COMPANY REGISTER (NUMBER, COURT)', 1],
  ['seller_more', 'FURTHER IMPRINT DETAILS (MANAGEMENT, AUTHORITY, CHAMBER)', 3],
];
const TEXTS: [TextField, string, number][] = [
  ['terms', 'TERMS', 8],
  ['privacy', 'PRIVACY', 8],
  ['shipping_note', 'SHIPPING COSTS, DELIVERY AREA AND TIME', 3],
  ['withdrawal', 'RIGHT OF WITHDRAWAL (CONSUMERS)', 8],
];

export function SettingsAdmin({ onAuthLost }: { onAuthLost: () => void }) {
  const [view, setView] = useState<SettingsView | null>(null);
  const [form, setForm] = useState<ShopSettings | null>(null);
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

  useEffect(() => {
    admin
      .settings()
      .then((v) => {
        setView(v);
        setForm(v.settings);
      })
      .catch((err: unknown) => fail(err, 'Could not load the settings'));
  }, [fail]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!form) return;
    setBusy(true);
    setError('');
    setFieldErrors({});
    setSaved(false);
    try {
      const v = await admin.saveSettings(form);
      setView(v);
      setForm(v.settings);
      setSaved(true);
    } catch (err) {
      fail(err, 'Could not save');
    } finally {
      setBusy(false);
    }
  }

  const input = ([field, label, rows]: [TextField, string, number]) => (
    <label className="field" key={field}>
      <span className="field__label mono">
        {label}
        {view?.missing.includes(field) && <span className="field__req"> — MISSING</span>}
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
          <p className="resource__eyebrow mono">SHOP SETTINGS</p>
          <h1 className="resource__title">Who sells here, and to whom</h1>
          <p className="resource__desc">
            These stand on the shop&rsquo;s pages and in the confirmation mail. What your business has to state is for you
            and your lawyer to decide; the shop only shows it and says which usual parts are blank.
          </p>
          {view?.updated_at && <p className="resource__desc">Last saved {fmtDateTime(view.updated_at)} by {view.updated_by}.</p>}
        </div>
      </div>
      {view && !view.mail && (
        <p className="resource__error mono" role="alert">
          NO MAILS GO OUT: SET UP PS-03 (NOTIFICATION_URL) — CONSUMERS ARE OWED A CONFIRMATION AND A WITHDRAWAL RECEIPT BY MAIL.
        </p>
      )}
      {form && (
        <form className="checkout checkout--wide" onSubmit={(e) => void submit(e)}>
          <fieldset className="choice">
            <legend className="field__label mono">WHO MAY ORDER</legend>
            <label className="choice__item">
              <input type="radio" name="audience" checked={form.audience === 'business'} onChange={() => setForm({ ...form, audience: 'business' })} />
              <span>Businesses only — every buyer names a company and confirms ordering for it</span>
            </label>
            <label className="choice__item">
              <input type="radio" name="audience" checked={form.audience === 'everyone'} onChange={() => setForm({ ...form, audience: 'everyone' })} />
              <span>Everyone, consumers included — needs every field below that is marked as missing</span>
            </label>
          </fieldset>
          <h2 className="section-title mono">SELLER (IMPRINT)</h2>
          {SELLER.map(input)}
          <h2 className="section-title mono">TEXTS</h2>
          <p className="checkout__line">
            Paste the text itself, or only the address (https://…) of a page that has it. For consumers paste the text: the
            confirmation mail has to carry it, and a link does not. The shop adds no shipping costs to an order — include them
            in your prices and say so.
          </p>
          {TEXTS.map(input)}
          {error && <div className="resource__error mono" role="alert">{error}</div>}
          <div className="cart__actions">
            <button className="btn btn--primary" type="submit" disabled={busy}>{busy ? 'SAVING…' : 'SAVE'}</button>
            {saved && <span className="checkout__note mono" role="status">SAVED</span>}
          </div>
        </form>
      )}
    </section>
  );
}
