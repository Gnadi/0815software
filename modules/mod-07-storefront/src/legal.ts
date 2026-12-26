import type { ShopSettings } from '../shared/types';
import { t } from './i18n';

export const LEGAL_PAGES = {
  imprint: { title: t('Imprint'), field: null },
  terms: { title: t('Terms'), field: 'terms' },
  privacy: { title: t('Privacy'), field: 'privacy' },
  withdrawal: { title: t('Right of withdrawal'), field: 'withdrawal' },
  shipping: { title: t('Shipping and delivery'), field: 'shipping_note' },
} as const satisfies Record<string, { title: string; field: keyof ShopSettings | null }>;
export type LegalPageName = keyof typeof LEGAL_PAGES;

export const isLegalPage = (name: string): name is LegalPageName => Object.hasOwn(LEGAL_PAGES, name);

/** The seller may keep a text on their own website — then the setting is just its address. */
export const isLink = (text: string): boolean => /^https?:\/\/\S+$/.test(text) && URL.canParse(text);

/** Where a legal page is: here, or where the seller keeps it. */
export function legalHref(page: LegalPageName, settings: ShopSettings): string {
  const { field } = LEGAL_PAGES[page];
  const text = field === null ? '' : settings[field];
  return isLink(text) ? text : `/legal/${page}`;
}

/** Without the consumers' pages when none may order here. */
export function footerPages(settings: ShopSettings): LegalPageName[] {
  return (Object.keys(LEGAL_PAGES) as LegalPageName[]).filter(
    (page) => (page !== 'withdrawal' || settings.audience === 'everyone') && (page !== 'shipping' || settings.shipping_note !== ''),
  );
}
