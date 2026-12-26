import type { ShopSettings } from '../../shared/types';
import { isLink, LEGAL_PAGES, type LegalPageName } from '../legal';
import { t } from '../i18n';

/** One of the shop's own legal pages: the seller's text, shown as they wrote it. */
export function LegalPage({ page, settings, onBrowse }: { page: LegalPageName; settings: ShopSettings; onBrowse: () => void }) {
  const text = page === 'imprint' ? '' : settings[LEGAL_PAGES[page].field!];
  return (
    <section>
      <div className="resource__head">
        <div>
          <p className="resource__eyebrow mono">{t('LEGAL')}</p>
          <h1 className="resource__title">{LEGAL_PAGES[page].title}</h1>
        </div>
      </div>
      {page === 'imprint' ? (
        <Imprint settings={settings} />
      ) : text === '' ? (
        <NotFilledIn />
      ) : isLink(text) ? (
        <p>
          <a className="linklike" href={text}>{text}</a>
        </p>
      ) : (
        <div className="legaltext">{text}</div>
      )}
      <div className="cart__actions">
        <button className="btn btn--ghost" onClick={onBrowse}>{t('← BACK TO THE SHOP')}</button>
      </div>
    </section>
  );
}

function NotFilledIn() {
  return <p className="legaltext">{t('The operator of this shop has not filled this page in yet (Admin → Shop settings).')}</p>;
}

function Imprint({ settings: s }: { settings: ShopSettings }) {
  if (s.seller_name === '') return <NotFilledIn />;
  const rows: [string, string][] = [
    [t('COMPANY'), s.seller_name],
    [t('ADDRESS'), s.seller_address],
    [t('EMAIL'), s.seller_email],
    [t('PHONE'), s.seller_phone],
    [t('VAT ID'), s.seller_vat_id],
    [t('REGISTER'), s.seller_register],
  ];
  return (
    <>
      <dl className="imprint">
        {rows
          .filter(([, value]) => value !== '')
          .map(([label, value]) => (
            <div key={label} className="imprint__row">
              <dt className="mono">{label}</dt>
              <dd>{value === s.seller_email ? <a className="linklike" href={`mailto:${value}`}>{value}</a> : value}</dd>
            </div>
          ))}
      </dl>
      {s.seller_more !== '' && <div className="legaltext">{s.seller_more}</div>}
    </>
  );
}
