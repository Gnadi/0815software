import { useState, type FormEvent } from 'react';
import { ORDER_BUTTON } from '../../shared/legal';
import type { Buyer, Cart, ShopConfig } from '../../shared/types';
import { ApiError, shop, type CheckoutResult } from '../api';
import { fmtEur } from '../format';
import { isLink, legalHref } from '../legal';
import { fmtRate } from '../../shared/vat';
import { t, tx, verbatim } from '../i18n';

/** What is typed on this page. */
export interface CheckoutForm {
  buyer: Buyer | null;
  company: string;
  vatId: string;
  name: string;
  email: string;
  address: string;
}
export const EMPTY_CHECKOUT: CheckoutForm = { buyer: null, company: '', vatId: '', name: '', email: '', address: '' };

/**
 * The last page before a contract. What is bought, for how much and under
 * which terms stands directly above the one button that orders it (§ 312j
 * Abs. 2 and 3 BGB) — nothing between them but how it is paid.
 */
export function CheckoutView({
  cart,
  config,
  form,
  onForm,
  onBack,
  onPlaced,
  onCartChange,
  onCartInvalid,
}: {
  cart: Cart;
  config: ShopConfig;
  form: CheckoutForm;
  onForm: (form: CheckoutForm) => void;
  onBack: () => void;
  onPlaced: (result: CheckoutResult) => void;
  /** The cart moved, but the order can still be placed: show it anew. */
  onCartChange: () => void;
  /** It cannot be placed as it is. */
  onCartInvalid: () => void;
}) {
  const s = config.settings;
  const { buyer, company, vatId, name, email, address } = form;
  const set = (change: Partial<CheckoutForm>) => onForm({ ...form, ...change });
  const [payment, setPayment] = useState<'online' | 'invoice'>(config.online_payments ? 'online' : 'invoice');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const asBusiness = s.audience === 'business' || buyer === 'business';

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await shop.checkout({
        buyer,
        ...(asBusiness ? { company, vat_id: vatId } : {}),
        name,
        email,
        address,
        payment,
        expected_gross_cents: cart.totals.gross_cents,
      });
      // On to the payment page; it leads back to the order's own.
      if (result.payment?.checkout_url) window.location.assign(result.payment.checkout_url);
      else onPlaced(result);
    } catch (err) {
      setBusy(false);
      if (err instanceof ApiError && err.items.length > 0) {
        // Stock moved under us — nothing was charged or decremented.
        setError(
          t('Stock changed while you were shopping: {items}. Your cart was not touched — please adjust it.', {
            items: err.items.map((i) => t('{name} (only {available} left)', { name: i.name, available: i.available })).join(', '),
          }),
        );
        onCartInvalid();
        return;
      }
      if (err instanceof ApiError && err.status === 409) onCartChange();
      setError(err instanceof ApiError ? [err.message, ...err.details.map((d) => d.message)].join(' — ') : t('Checkout failed — nothing was ordered'));
    }
  }

  return (
    <section>
      <button className="backlink mono" onClick={onBack}>{t('← BACK TO CART')}</button>
      <div className="resource__head">
        <div>
          <p className="resource__eyebrow mono">{t('CHECKOUT')}</p>
          <h1 className="resource__title">{t('Where should it go?')}</h1>
          {s.audience === 'business' && <p className="resource__desc">{t('We sell to businesses only.')}</p>}
        </div>
      </div>

      <form onSubmit={(e) => void submit(e)}>
        <div className="checkout">
          {s.audience === 'everyone' && (
            <fieldset className="choice">
              <legend className="field__label mono">{t('I AM ORDERING')} <span className="field__req">*</span></legend>
              <label className="choice__item">
                <input type="radio" name="buyer" required checked={buyer === 'business'} onChange={() => set({ buyer: 'business' })} />
                <span>{t('For a company or as self-employed')}</span>
              </label>
              <label className="choice__item">
                <input type="radio" name="buyer" required checked={buyer === 'consumer'} onChange={() => set({ buyer: 'consumer' })} />
                <span>{t('As a private person')}</span>
              </label>
            </fieldset>
          )}
          {asBusiness && (
            <>
              <label className="field">
                <span className="field__label mono">{t('COMPANY')} <span className="field__req">*</span></span>
                <input className="field__input" value={company} onChange={(e) => set({ company: e.target.value })} autoComplete="organization" required maxLength={160} />
              </label>
              <label className="field">
                <span className="field__label mono">{t('VAT ID')}</span>
                <input className="field__input" value={vatId} onChange={(e) => set({ vatId: e.target.value })} placeholder={verbatim('ATU12345678')} maxLength={30} />
              </label>
            </>
          )}
          <label className="field">
            <span className="field__label mono">{asBusiness ? t('CONTACT PERSON') : t('FULL NAME')} <span className="field__req">*</span></span>
            <input className="field__input" value={name} onChange={(e) => set({ name: e.target.value })} autoComplete="name" required maxLength={160} />
          </label>
          <label className="field">
            <span className="field__label mono">{t('EMAIL')} <span className="field__req">*</span></span>
            <input className="field__input" type="email" value={email} onChange={(e) => set({ email: e.target.value })} autoComplete="email" required maxLength={160} />
          </label>
          <label className="field">
            <span className="field__label mono">{t('SHIPPING ADDRESS')} <span className="field__req">*</span></span>
            <textarea
              className="field__input"
              rows={4}
              value={address}
              onChange={(e) => set({ address: e.target.value })}
              autoComplete="street-address"
              placeholder={t('Street and number\nPostal code, city\nCountry')}
              required
              maxLength={500}
            />
          </label>
          {s.audience === 'business' && (
            <label className="choice__item">
              <input type="checkbox" required checked={buyer === 'business'} onChange={(e) => set({ buyer: e.target.checked ? 'business' : null })} />
              <span>{t('I order for a business, not as a consumer.')} <span className="field__req">*</span></span>
            </label>
          )}
          {config.online_payments ? (
            <fieldset className="choice">
              <legend className="field__label mono">{t('PAYMENT')}</legend>
              <label className="choice__item">
                <input type="radio" name="payment" checked={payment === 'online'} onChange={() => setPayment('online')} />
                <span>{t('Online, right after ordering')}</span>
              </label>
              <label className="choice__item">
                <input type="radio" name="payment" checked={payment === 'invoice'} onChange={() => setPayment('invoice')} />
                <span>{t('On invoice')}</span>
              </label>
            </fieldset>
          ) : (
            <p className="checkout__line">{t('Payment: on invoice.')}</p>
          )}
        </div>

        <h2 className="section-title mono">{t('YOUR ORDER')}</h2>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th className="mono">{t('PRODUCT')}</th>
                <th className="mono">{t('QTY')}</th>
                <th className="mono">{t('UNIT PRICE')}</th>
                <th className="mono">{t('LINE TOTAL')}</th>
              </tr>
            </thead>
            <tbody>
              {cart.lines.map((line) => (
                <tr key={line.product_id}>
                  <td>
                    {line.name} <span className="table__id mono">{line.sku}</span>
                  </td>
                  <td className="table__num mono">{line.quantity}</td>
                  <td className="table__num mono">{fmtEur(line.unit_price_cents)}</td>
                  <td className="table__num mono">{fmtEur(line.line_gross_cents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="totals">
          {cart.totals.shipping_cents > 0 ? (
            <div className="totals__row mono"><span>{t('INCL. SHIPPING')}</span><span>{fmtEur(cart.totals.shipping_cents)}</span></div>
          ) : (
            s.shipping_cents > 0 && <div className="totals__row mono"><span>{t('SHIPPING')}</span><span>{t('FREE')}</span></div>
          )}
          <div className="totals__row mono"><span>{t('NET')}</span><span>{fmtEur(cart.totals.net_cents)}</span></div>
          {cart.totals.by_rate.map((r) => (
            <div key={r.rate} className="totals__row mono"><span>{t('{rate}% VAT{#shop}', { rate: fmtRate(r.rate) })}</span><span>{fmtEur(r.vat_cents)}</span></div>
          ))}
          <div className="totals__row totals__row--gross mono"><span>{t('TOTAL')}</span><span>{fmtEur(cart.totals.gross_cents)}</span></div>
        </div>

        <div className="checkout checkout__order">
          {s.shipping_note !== '' && !isLink(s.shipping_note) && (
            <p className="checkout__line checkout__line--text">{s.shipping_note}</p>
          )}
          <p className="checkout__line">
            {s.terms !== '' && <>{tx('Our {terms} apply.', { terms: <a className="linklike" href={legalHref('terms', s)} target="_blank" rel="noreferrer">{t('terms')}</a> })} </>}
            {isLink(s.shipping_note) && <><a className="linklike" href={s.shipping_note} target="_blank" rel="noreferrer">{t('Shipping costs and delivery')}</a>. </>}
            {buyer === 'consumer' && (
              <>{tx('You may {withdraw}.', { withdraw: <a className="linklike" href={legalHref('withdrawal', s)} target="_blank" rel="noreferrer">{t('withdraw from the contract')}</a> })} </>
            )}
            {tx('How we use your data: {privacy}.', { privacy: <a className="linklike" href={legalHref('privacy', s)} target="_blank" rel="noreferrer">{t('privacy')}</a> })}
          </p>
          {error && <div className="resource__error mono" role="alert">{error}</div>}
          <button className="btn btn--primary btn--legal" type="submit" disabled={busy || cart.lines.length === 0}>
            {ORDER_BUTTON}
          </button>
          <p className="checkout__note mono">{busy ? t('PLACING YOUR ORDER…') : t('ORDERS WITH AN OBLIGATION TO PAY.')}</p>
        </div>
      </form>
    </section>
  );
}
