import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * An offer becomes an order becomes an invoice. The rates each module takes and
 * the contract that carries them are copies of one file each, because no
 * package imports another — so they are held to each other here.
 */
const modules = join(import.meta.dirname, '..', '..', 'modules');
const read = (path: string) => readFileSync(join(modules, path), 'utf8');

const COPIES: Record<string, string[]> = {
  'shared/vat.ts': ['mod-04-invoice-billing', 'mod-07-storefront', 'mod-13-offers', 'mod-17-orders-delivery'],
  'server/retention.ts': ['mod-03-inventory-management', 'mod-04-invoice-billing', 'mod-06-procurement-tracker', 'mod-07-storefront', 'mod-11-time-tracking', 'mod-17-orders-delivery'],
  'src/components/EraseCustomer.tsx': ['mod-07-storefront', 'mod-17-orders-delivery'],
  'src/components/EraseContact.tsx': ['mod-03-inventory-management', 'mod-06-procurement-tracker'],
  'server/party-backfill.ts': ['mod-04-invoice-billing', 'mod-06-procurement-tracker', 'mod-10-crm-lite', 'mod-13-offers'],
  'server/party-links.ts': ['mod-04-invoice-billing', 'mod-13-offers'],
  'shared/transfer.ts': ['mod-04-invoice-billing', 'mod-10-crm-lite', 'mod-11-time-tracking', 'mod-13-offers', 'mod-17-orders-delivery'],
};

describe.each(Object.entries(COPIES))('%s', (file, [first, ...rest]) => {
  it.each(rest)('is the same in %s', (module) => {
    expect(read(`${module}/${file}`)).toBe(read(`${first}/${file}`));
  });
});
