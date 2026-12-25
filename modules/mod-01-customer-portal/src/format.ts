import { language, t } from './i18n';

/**
 * Days and moments as the customer's language writes them. English spells the
 * month: customers are abroad too, and 03/04 is a different day in London than
 * in New York.
 */
const locale = (): string => (language() === 'en' ? 'en-GB' : language());
const month = (): '2-digit' | 'short' => (language() === 'en' ? 'short' : '2-digit');

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString(locale(), {
    day: '2-digit',
    month: month(),
    year: 'numeric',
  });
}

export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString(locale(), {
    day: '2-digit',
    month: month(),
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const DOC_TYPES: Record<string, string> = {
  invoice: t('INVOICE'),
  delivery_note: t('DELIVERY NOTE'),
  statement: t('STATEMENT{#account}'),
};

/** The kind of a document in words; one this screen does not know shows as it is stored. */
export function docType(type: string): string {
  return DOC_TYPES[type] ?? type.replace('_', ' ').toUpperCase();
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}
