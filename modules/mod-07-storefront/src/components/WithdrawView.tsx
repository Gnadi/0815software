import { useState, type FormEvent } from 'react';
import { WITHDRAW_CONFIRM_BUTTON } from '../../shared/legal';
import type { ShopConfig } from '../../shared/types';
import { ApiError, shop, type WithdrawalReceipt } from '../api';
import { fmtDateTime } from '../format';

/**
 * The electronic withdrawal function (§ 356a BGB, § 13a FAGG): who, which contract, where
 * the receipt goes — then one button that sends it. No sign-in, no reason
 * asked, no "are you sure".
 */
export function WithdrawView({ config, orderRef = '', onBrowse }: { config: ShopConfig; orderRef?: string; onBrowse: () => void }) {
  const [form, setForm] = useState({ name: '', order_ref: orderRef, email: '', scope: '' });
  const [receipt, setReceipt] = useState<WithdrawalReceipt | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (field: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [field]: e.target.value });

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      setReceipt(await shop.withdraw(form));
    } catch (err) {
      setError(err instanceof ApiError ? [err.message, ...err.details.map((d) => d.message)].join(' — ') : 'It was not sent. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  if (receipt) {
    return (
      <section>
        <div className="resource__head">
          <div>
            <p className="resource__eyebrow mono">WITHDRAWAL</p>
            <h1 className="resource__title">We received it.</h1>
            <p className="resource__desc">
              {fmtDateTime(receipt.received_at)} UTC.{' '}
              {config.mail ? `A copy goes to ${receipt.email}.` : 'Please print or save this page: it is your receipt.'}
            </p>
          </div>
        </div>
        <dl className="imprint">
          <div className="imprint__row"><dt className="mono">NAME</dt><dd>{receipt.name}</dd></div>
          <div className="imprint__row"><dt className="mono">ORDER</dt><dd>{receipt.order_ref}</dd></div>
          <div className="imprint__row"><dt className="mono">WITHDRAWN</dt><dd>{receipt.scope || 'The whole order'}</dd></div>
          <div className="imprint__row"><dt className="mono">EMAIL</dt><dd>{receipt.email}</dd></div>
        </dl>
        <div className="cart__actions">
          <button className="btn btn--ghost" onClick={onBrowse}>← BACK TO THE SHOP</button>
          <button className="btn btn--ghost" onClick={() => window.print()}>PRINT</button>
        </div>
      </section>
    );
  }

  return (
    <section>
      <div className="resource__head">
        <div>
          <p className="resource__eyebrow mono">WITHDRAWAL</p>
          <h1 className="resource__title">Withdraw from a contract.</h1>
          <p className="resource__desc">
            For consumers. You need not give a reason; we answer with a receipt at once.
          </p>
        </div>
      </div>
      <form className="checkout" onSubmit={(e) => void submit(e)}>
        <label className="field">
          <span className="field__label mono">YOUR NAME <span className="field__req">*</span></span>
          <input className="field__input" value={form.name} onChange={set('name')} autoComplete="name" required maxLength={160} />
        </label>
        <label className="field">
          <span className="field__label mono">ORDER REFERENCE <span className="field__req">*</span></span>
          <input className="field__input" value={form.order_ref} onChange={set('order_ref')} placeholder="ORD-2026-0001" required maxLength={60} />
        </label>
        <label className="field">
          <span className="field__label mono">EMAIL FOR THE RECEIPT <span className="field__req">*</span></span>
          <input className="field__input" type="email" value={form.email} onChange={set('email')} autoComplete="email" required maxLength={160} />
        </label>
        <label className="field">
          <span className="field__label mono">ONLY PART OF THE ORDER? WHICH ITEMS</span>
          <textarea className="field__input" rows={3} value={form.scope} onChange={set('scope')} maxLength={1000} placeholder="Leave empty to withdraw from the whole order" />
        </label>
        {error && <div className="resource__error mono" role="alert">{error}</div>}
        <button className="btn btn--primary btn--legal" type="submit" disabled={busy}>
          {WITHDRAW_CONFIRM_BUTTON}
        </button>
        <p className="checkout__note mono">THIS BUTTON SENDS YOUR WITHDRAWAL.</p>
      </form>
    </section>
  );
}
