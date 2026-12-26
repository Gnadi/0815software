import { t } from './i18n';

/**
 * What a refusal calls the field it is about. The server names the property of
 * the request (`vat_id`, `lines[0].quantity`); a person knows the field by
 * what the form says. A field without a name here is shown as it came.
 */
const NAMES: Record<string, string> = {
  name: t('Name'),
  email: t('Email'),
  address: t('Address'),
  street: t('Street'),
  postcode: t('Postcode'),
  city: t('City'),
  country: t('Country'),
  country_code: t('Country'),
  vat_id: t('VAT id'),
  vatId: t('VAT id'),
  taxNumber: t('Tax number'),
  registration: t('Register number'),
  identifier: t('Seller identifier'),
  iban: t('IBAN'),
  bic: t('BIC'),
  contactName: t('Contact person'),
  phone: t('Contact phone'),
  einvoice_address: t('E-invoice address'),
  einvoiceAddress: t('E-invoice address'),
  einvoice_format: t('E-invoice format'),
  buyer_reference: t('Buyer reference'),
  supplier_number: t('Our supplier number'),
  debtor_account: t('Debtor account'),
  debtor_address: t('Our own address'),
  note: t('Note'),
  reason: t('Reason'),
  customer_id: t('Customer'),
  creditor_id: t('Creditor'),
  reference: t('Their invoice no.'),
  remittance: t('Payment reference'),
  amount_cents: t('Amount'),
  net_cents: t('Net amount'),
  issue_date: t('Invoice date'),
  due_date: t('Due{#date}'),
  delivery_date: t('Service date'),
  period_start: t('Service period from'),
  period_end: t('Service period to'),
  start_date: t('First period starts'),
  end_date: t('Last period starts by'),
  execution_date: t('Execution date'),
  date: t('Date'),
  from: t('From'),
  to: t('To'),
  po_number: t('Purchase order'),
  payment_terms_days: t('Payment terms (days)'),
  tax_exemption_category: t('Why 0 % VAT'),
  tax_exemption_reason: t('Exemption text'),
  lines: t('Line items'),
  description: t('Description'),
  quantity: t('Quantity'),
  unit: t('Unit'),
  unit_price_cents: t('Unit price'),
  vat_rate: t('VAT'),
  days_after_due: t('From day'),
  fee_cents: t('Fee'),
  text: t('Letter text'),
  min_days_between: t('Days between notices'),
  interest_rate_percent: t('Interest'),
  creditor_name: t('Creditor'),
  creditor_iban: t('IBAN'),
  creditor_bic: t('BIC'),
  interval: t('Rhythm'),
};

export function fieldName(field: string): string {
  const row = /^(lines|levels)\[(\d+)\]\.(\w+)$/.exec(field);
  if (row) {
    const number = Number(row[2]) + 1;
    return `${row[1] === 'lines' ? t('Line {number}', { number }) : t('Level {number}', { number })}, ${fieldName(row[3]!)}`;
  }
  // `customer.street`, `seller.vatId`: whose it is, and which.
  const owned = /^(customer|seller)\.(\w+)$/.exec(field);
  if (owned) return `${owned[1] === 'customer' ? t('Customer') : t('Seller')}, ${fieldName(owned[2]!)}`;
  // A bill in a payment run, `bill:12.creditor_iban`: its reference stands in the text.
  const bill = /^bill:\d+\.(\w+)$/.exec(field);
  if (bill) return fieldName(bill[1]!);
  return Object.hasOwn(NAMES, field) ? NAMES[field]! : field;
}
