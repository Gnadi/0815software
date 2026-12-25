import { useState } from 'react';
import type { Cart, ShopSettings } from '../../shared/types';
import { ApiError, shop } from '../api';
import { fmtEur } from '../format';
import { ProductMark } from './ProductMark';
import { fmtRate } from '../../shared/vat';
import { t } from '../i18n';

export function CartView({
  settings,
  cart,
  onCartChange,
  onBrowse,
  onCheckout,
}: {
  settings: ShopSettings;
  cart: Cart;
  onCartChange: (cart: Cart) => void;
  onBrowse: () => void;
  onCheckout: () => void;
}) {
  const [error, setError] = useState('');

  async function setQuantity(productId: number, quantity: number) {
    setError('');
    try {
      onCartChange(await shop.setQuantity(productId, quantity));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('Could not update the cart'));
    }
  }

  const blocked = cart.lines.some((l) => l.quantity > l.available);

  if (cart.lines.length === 0) {
    return (
      <section>
        <div className="resource__head">
          <div>
            <p className="resource__eyebrow mono">{t('CART')}</p>
            <h1 className="resource__title">{t('Nothing here yet.')}</h1>
          </div>
        </div>
        <button className="btn btn--ghost" onClick={onBrowse}>{t('BROWSE THE CATALOGUE →')}</button>
      </section>
    );
  }

  return (
    <section>
      <div className="resource__head">
        <div>
          <p className="resource__eyebrow mono">{t('CART')}</p>
          <h1 className="resource__title">{t('Your cart.')}</h1>
          <p className="resource__desc">{t('Prices are live until checkout — then they are locked into the order.')}</p>
          {settings.shipping_cents > 0 && (
            <p className="resource__desc">
              {settings.free_shipping_from_cents === null
                ? t('Shipping: {cost}.', { cost: fmtEur(settings.shipping_cents) })
                : t('Shipping: {cost}, free from {from}.', { cost: fmtEur(settings.shipping_cents), from: fmtEur(settings.free_shipping_from_cents) })}
            </p>
          )}
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('PRODUCT')}</th>
              <th className="mono">{t('UNIT PRICE')}</th>
              <th className="mono">{t('QTY')}</th>
              <th className="mono">{t('LINE TOTAL')}</th>
              <th className="mono" />
            </tr>
          </thead>
          <tbody>
            {cart.lines.map((line) => (
              <tr key={line.product_id}>
                <td>
                  <div className="cartline">
                    <ProductMark name={line.name} accent={line.accent} size="thumb" />
                    <div>
                      <div>{line.name}</div>
                      <div className="table__id mono">{line.sku}</div>
                      {line.quantity > line.available && (
                        <div className="field__error mono" role="alert">
                          {t('ONLY {available} AVAILABLE — REDUCE THE QUANTITY', { available: line.available })}
                        </div>
                      )}
                    </div>
                  </div>
                </td>
                <td className="table__num mono">{fmtEur(line.unit_price_cents)}</td>
                <td>
                  <input aria-label={t('Quantity of {name}', { name: line.name })}
                    className="field__input cartline__qty"
                    type="number"
                    min={0}
                    value={line.quantity}
                    onChange={(e) => {
                      const q = Math.max(0, Math.floor(Number(e.target.value)) || 0);
                      void setQuantity(line.product_id, q);
                    }}
                  />
                </td>
                <td className="table__num mono">{fmtEur(line.line_gross_cents)}</td>
                <td>
                  <button
                    className="rowbtn rowbtn--danger mono"
                    onClick={() => void setQuantity(line.product_id, 0)}
                  >
                    {t('REMOVE')}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="totals">
        {cart.totals.shipping_cents > 0 ? (
          <div className="totals__row mono"><span>{t('INCL. SHIPPING')}</span><span>{fmtEur(cart.totals.shipping_cents)}</span></div>
        ) : (
          settings.shipping_cents > 0 && <div className="totals__row mono"><span>{t('SHIPPING')}</span><span>{t('FREE')}</span></div>
        )}
        {cart.totals.by_rate.map((r) => (
          <div key={r.rate} className="totals__row mono">
            <span>{t('INCL. {rate}% VAT', { rate: fmtRate(r.rate) })}</span>
            <span>{fmtEur(r.vat_cents)}</span>
          </div>
        ))}
        <div className="totals__row mono">
          <span>{t('NET')}</span>
          <span>{fmtEur(cart.totals.net_cents)}</span>
        </div>
        <div className="totals__row totals__row--gross mono">
          <span>{t('TOTAL')}</span>
          <span>{fmtEur(cart.totals.gross_cents)}</span>
        </div>
      </div>

      <div className="cart__actions">
        <button className="btn btn--ghost" onClick={onBrowse}>{t('← KEEP BROWSING')}</button>
        <button className="btn btn--primary" onClick={onCheckout} disabled={blocked}>
          {t('CHECKOUT →')}
        </button>
      </div>
    </section>
  );
}
