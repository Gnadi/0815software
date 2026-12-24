import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). Everything here hangs on
 * the account, and the account on its address.
 */
export function subjectRules(documentsDir: string): SubjectRules {
  return {
    holds: 'Customers with an account in the portal: their account, their orders with what happened to them, and the documents shared with them.',
    tables: {
      customers: {
        heading: 'Portal account',
        person: 'email',
        show: 'id email name company created_at',
        names: 'name',
        omit: {
          password_hash: 'a check value of the password, not the password; handing it out would only help somebody guess it',
          token_version: 'a counter that ends old sign-ins',
        },
      },
      orders: { heading: 'Orders', via: { customer_id: 'customers' }, show: 'id customer_id order_no status currency total_cents placed_at' },
      order_items: { heading: 'What was ordered', via: { order_id: 'orders' }, show: 'id order_id sku description quantity unit_price_cents' },
      order_events: { heading: 'What happened to the orders', via: { order_id: 'orders' }, text: 'note', show: 'id order_id status at note' },
      documents: {
        heading: 'Documents shared with them',
        via: { customer_id: 'customers' },
        show: 'id customer_id order_id doc_type title filename size_bytes created_at',
        file: {
          name: 'filename',
          from: 'stored_name',
          read: (stored) => {
            const path = resolve(documentsDir, stored);
            return existsSync(path) ? readFileSync(path) : null;
          },
        },
      },
      sessions: {
        heading: 'Sign-ins to the portal',
        via: { subject: 'customers' },
        show: 'subject created_at expires_at revoked_at',
        omit: { id: 'a key to the session' },
      },
    },
  };
}
