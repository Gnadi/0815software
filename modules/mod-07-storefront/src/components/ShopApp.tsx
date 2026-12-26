import { useCallback, useEffect, useRef, useState } from 'react';
import { WITHDRAW_BUTTON } from '../../shared/legal';
import { SHOP_SETTINGS_DEFAULT, type Cart, type ShopConfig } from '../../shared/types';
import { shop, type CheckoutResult } from '../api';
import { Catalogue } from './Catalogue';
import { CartView } from './CartView';
import { CheckoutView, EMPTY_CHECKOUT } from './CheckoutView';
import { OrderStatusView } from './OrderStatusView';
import { footerPages, LEGAL_PAGES, legalHref, type LegalPageName } from '../legal';
import { LegalPage } from './LegalPage';
import { LanguagePicker } from './LanguagePicker';
import { ProductView } from './ProductView';
import { WithdrawView } from './WithdrawView';
import { useView, type Screens } from '../view';
import { t, verbatim } from '../i18n';

export type ShopView =
  | { name: 'catalogue' }
  | { name: 'product'; id: number }
  | { name: 'cart' }
  | { name: 'checkout' }
  | { name: 'confirmation'; result: CheckoutResult }
  | { name: 'status'; ref: string; token: string }
  | { name: 'legal'; page: LegalPageName }
  | { name: 'withdraw'; ref: string };

/**
 * What each page's address carries (src/view.ts). An order's page has none
 * here: its link from the confirmation holds the key to it. The legal pages and
 * the withdrawal have paths of their own (src/App.tsx).
 */
const SCREENS: Screens<ShopView> = { catalogue: [], product: ['id'], cart: [], checkout: [], confirmation: null, status: null, legal: null, withdraw: null };

const EMPTY_CART: Cart = {
  lines: [],
  totals: { net_cents: 0, vat_cents: 0, gross_cents: 0, shipping_cents: 0, by_rate: [] },
  item_count: 0,
};

/** What the browser tab and a screen reader call the page. */
function titleOf(view: ShopView, product: string): string {
  switch (view.name) {
    case 'catalogue':
      return t('Shop');
    case 'product':
      return product;
    case 'cart':
      return t('Cart');
    case 'checkout':
      return t('Checkout');
    case 'confirmation':
    case 'status':
      return t('Order {ref}{#shop}', { ref: view.name === 'status' ? view.ref : view.result.ref });
    case 'legal':
      return LEGAL_PAGES[view.page].title;
    case 'withdraw':
      return WITHDRAW_BUTTON;
  }
}

const NO_CONFIG: ShopConfig = { online_payments: false, mail: false, settings: SHOP_SETTINGS_DEFAULT };

export function ShopApp({ initialView = { name: 'catalogue' } }: { initialView?: ShopView }) {
  // Back from the checkout leads to the cart; from the confirmation, not into the checkout again.
  const { view, setView } = useView<ShopView>(SCREENS, initialView, { passing: ['checkout'] });
  // Kept here, so a look into the cart does not cost the address.
  const [form, setForm] = useState(EMPTY_CHECKOUT);
  // Null until the server has answered: the checkout and the legal pages must
  // not show the defaults as if the seller had said so.
  const [config, setConfig] = useState<ShopConfig | null>(null);
  const [configFailed, setConfigFailed] = useState(false);
  const [cart, setCart] = useState<Cart>(EMPTY_CART);
  /** Something was typed into the withdrawal, or it was sent. */
  const [withdrawing, setWithdrawing] = useState(false);

  /** The name of the product on screen; its page loads it. */
  const [product, setProduct] = useState('');

  const refreshCart = useCallback(async () => {
    setCart(await shop.cart());
  }, []);

  useEffect(() => {
    void refreshCart();
  }, [refreshCart]);

  useEffect(() => {
    shop
      .config()
      .then(setConfig)
      .catch(() => setConfigFailed(true));
  }, []);

  const settings = (config ?? NO_CONFIG).settings;
  const seller = settings.seller_name;
  useEffect(() => {
    document.title = [titleOf(view, product), seller].filter(Boolean).join(' · ');
  }, [view, product, seller]);
  // A new page starts at its top, for the eye and for the keyboard: the button
  // that was pressed is gone, and the focus would be nowhere.
  const main = useRef<HTMLElement>(null);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    window.scrollTo(0, 0);
    main.current?.focus();
  }, [view]);

  const browse = () => setView({ name: 'catalogue' });
  // Another language is a reload (src/i18n.tsx), and some pages do not come back
  // from one: the confirmation and the withdrawal's receipt hold the only copy,
  // and an address typed in would have to be typed again.
  const lostOnReload = view.name === 'confirmation' || (view.name === 'withdraw' && withdrawing) || (form !== EMPTY_CHECKOUT && (view.name === 'cart' || view.name === 'checkout'));
  const needsConfig = view.name === 'checkout' || view.name === 'legal' || view.name === 'withdraw';

  return (
    <div className="shop">
      <header className="shopbar">
        <button className="shopbar__brand mono" onClick={() => setView({ name: 'catalogue' })}>
          <span className="shopbar__num">{verbatim('MOD-07')}</span>
          <span>{settings.seller_name || t('STOREFRONT')}</span>
        </button>
        <nav className="shopbar__nav mono">
          <button
            className={`shopbar__item ${view.name === 'catalogue' || view.name === 'product' ? 'is-active' : ''}`}
            onClick={() => setView({ name: 'catalogue' })}
          >
            {t('SHOP')}
          </button>
          <button
            className={`shopbar__item ${view.name === 'cart' ? 'is-active' : ''}`}
            onClick={() => setView({ name: 'cart' })}
          >
            {t('CART')}{cart.item_count > 0 ? ` (${cart.item_count})` : ''}
          </button>
          <a className="shopbar__item shopbar__item--dim" href="/admin">
            {t('ADMIN ↗')}
          </a>
        </nav>
        {!lostOnReload && (
          <div className="shopbar__lang mono">
            <LanguagePicker />
          </div>
        )}
      </header>
      <main className="shop__main" ref={main} tabIndex={-1}>
        {view.name === 'catalogue' && (
          <Catalogue onOpen={(id) => setView({ name: 'product', id })} />
        )}
        {view.name === 'product' && (
          <ProductView
            settings={settings}
            id={view.id}
            onName={setProduct}
            cart={cart}
            onCartChange={setCart}
            onBack={() => setView({ name: 'catalogue' })}
            onGoToCart={() => setView({ name: 'cart' })}
          />
        )}
        {view.name === 'cart' && (
          <CartView
            settings={settings}
            cart={cart}
            onCartChange={setCart}
            onBrowse={() => setView({ name: 'catalogue' })}
            onCheckout={() => setView({ name: 'checkout' })}
          />
        )}
        {needsConfig && !config && (
          <div className="boot mono" role={configFailed ? 'alert' : undefined}>
            {configFailed ? t('THE SHOP DOES NOT ANSWER — PLEASE RELOAD THE PAGE') : t('LOADING…')}
          </div>
        )}
        {view.name === 'legal' && config && <LegalPage page={view.page} settings={settings} onBrowse={browse} />}
        {view.name === 'withdraw' && config && <WithdrawView config={config} orderRef={view.ref} onTyped={() => setWithdrawing(true)} onBrowse={browse} />}
        {view.name === 'checkout' && config && (
          <CheckoutView
            cart={cart}
            config={config}
            form={form}
            onForm={setForm}
            onCartChange={() => void refreshCart()}
            onBack={() => setView({ name: 'cart' })}
            onPlaced={(result) => {
              setCart(EMPTY_CART);
              setForm(EMPTY_CHECKOUT);
              setView({ name: 'confirmation', result });
            }}
            onCartInvalid={() => {
              void refreshCart();
              setView({ name: 'cart' });
            }}
          />
        )}
        {view.name === 'confirmation' && (
          <OrderStatusView
            orderRef={view.result.ref}
            token={view.result.token}
            initial={view.result.order}
            confirmation
            config={config}
            onBrowse={() => setView({ name: 'catalogue' })}
          />
        )}
        {view.name === 'status' && (
          <OrderStatusView
            orderRef={view.ref}
            token={view.token}
            config={config}
            onBrowse={() => setView({ name: 'catalogue' })}
          />
        )}
      </main>
      <footer className="shop__foot mono">
        <nav className="shop__legal" aria-label={t('Legal')}>
          {footerPages(settings).map((page) => (
            <a key={page} href={legalHref(page, settings)}>
              {LEGAL_PAGES[page].title.toUpperCase()}
            </a>
          ))}
          {settings.audience === 'everyone' && (
            <a className="shop__withdraw" href="/withdraw">
              {WITHDRAW_BUTTON}
            </a>
          )}
        </nav>
        {t('0815SOFTWARE · MOD-07 STOREFRONT · AGPL-3.0 — NO SAAS FEES, NO REVENUE CUT')}
      </footer>
    </div>
  );
}
