import { useEffect, useState } from 'react';
import { computeTotals } from '../../shared/money';
import type { Cart, ShopProduct, ShopSettings } from '../../shared/types';
import { ApiError, shop } from '../api';
import { fmtEur, shippingHint } from '../format';
import { ProductMark } from './ProductMark';
import { fmtRate } from '../../shared/vat';
import { t } from '../i18n';

export function ProductView({
  settings,
  id,
  onName,
  cart,
  onCartChange,
  onBack,
  onGoToCart,
}: {
  settings: ShopSettings;
  id: number;
  /** Its name, once known — for the title of the page. */
  onName: (name: string) => void;
  cart: Cart;
  onCartChange: (cart: Cart) => void;
  onBack: () => void;
  onGoToCart: () => void;
}) {
  const [product, setProduct] = useState<ShopProduct | null>(null);
  const [quantity, setQuantity] = useState(1);
  const [error, setError] = useState('');
  const [added, setAdded] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    shop
      .product(id)
      .then((found) => {
        setProduct(found);
        onName(found.name);
      })
      .catch(() => setError(t('Product not found')));
  }, [id, onName]);

  if (!product) {
    return (
      <section>
        <button className="backlink mono" onClick={onBack}>{t('← BACK TO CATALOGUE')}</button>
        {error && <div className="resource__error mono" role="alert">{error}</div>}
      </section>
    );
  }

  const inCart = cart.lines.find((l) => l.product_id === product.id)?.quantity ?? 0;

  async function add() {
    if (!product) return;
    setBusy(true);
    setError('');
    setAdded(false);
    try {
      onCartChange(await shop.addToCart(product.id, quantity));
      setAdded(true);
    } catch (err) {
      if (err instanceof ApiError && err.items.length > 0) {
        const item = err.items[0]!;
        setError(t('Only {available} available — you already have {inCart} in the cart', { available: item.available, inCart }));
      } else {
        setError(err instanceof ApiError ? err.message : t('Could not add to cart'));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <button className="backlink mono" onClick={onBack}>{t('← BACK TO CATALOGUE')}</button>
      <div className="product">
        <ProductMark name={product.name} accent={product.accent} size="hero" />
        <div className="product__info">
          <p className="resource__eyebrow mono">
            {product.category_name.toUpperCase()} · {product.sku}
          </p>
          <h1 className="resource__title">{product.name}</h1>
          <p className="product__desc">{product.description}</p>
          <div className="product__price mono">
            {fmtEur(product.unit_price_cents)}
            <span className="product__vat">
              {' '}{t('incl. {rate}% VAT', { rate: fmtRate(product.vat_rate) })}
              {product.vat_rate > 0 && <> · {t('{amount} net', { amount: fmtEur(computeTotals([{ ...product, quantity: 1 }]).net_cents) })}</>}
            </span>
          </div>
          {shippingHint(settings) !== '' && <p className="product__shipping mono">{shippingHint(settings)}</p>}
          <div className="product__stock mono">
            {product.stock === 0
              ? t('OUT OF STOCK')
              : t('{n} IN STOCK', { n: product.stock })}
            {product.stock > 0 && inCart > 0 && <> · {t('{n} IN YOUR CART', { n: inCart })}</>}
          </div>
          {product.stock > 0 && (
            <div className="product__buy">
              <input aria-label={t('Quantity')}
                className="field__input product__qty"
                type="number"
                min={1}
                max={product.stock}
                value={quantity}
                onChange={(e) => setQuantity(Math.max(1, Math.floor(Number(e.target.value)) || 1))}
              />
              <button className="btn btn--primary" onClick={() => void add()} disabled={busy}>
                {busy ? t('ADDING…') : t('ADD TO CART →')}
              </button>
            </div>
          )}
          {error && <div className="resource__error mono" role="alert">{error}</div>}
          {added && !error && (
            <div className="product__added mono">
              {t('ADDED.')}{' '}
              <button className="linklike" onClick={onGoToCart}>
                {t('GO TO CART →')}
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
