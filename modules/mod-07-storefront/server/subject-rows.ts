import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). Everything
 * about a buyer hangs on the address they ordered with; the sign-in is the
 * shop owner's.
 */
export function subjectRules(): SubjectRules {
  return {
    holds: 'Buyers: their orders with payments, refunds and what happened to them, and the withdrawals they declared. Of the shop\'s staff: their sign-ins and what they did. A visitor who only filled a cart is not known.',
    tables: {
      orders: {
        heading: 'Orders',
        person: 'email',
        names: 'customer_name',
        by: 'paid_by',
        show: 'id ref status customer_name email address paid_at paid_by payment_ref cancelled_at created_at buyer company vat_id settings_id shipping_cents',
        acted: 'id ref paid_at paid_by',
      },
      order_lines: { heading: 'What was ordered', via: { order_id: 'orders' }, show: 'id order_id position product_id sku name quantity unit_price_cents vat_rate' },
      order_events: { heading: 'What happened to the orders', via: { order_id: 'orders' }, by: 'actor', text: 'note', show: 'id order_id status at note actor' },
      order_payments: {
        heading: 'Online payments',
        via: { order_id: 'orders' },
        by: 'refund_by',
        show: 'id order_id intent_id public_id amount_cents status started_at checked_at problem refund_by refund_pending_cents',
        acted: 'id order_id refund_by',
      },
      order_refunds: {
        heading: 'Money given back',
        via: { order_id: 'orders' },
        by: 'actor paid_by',
        show: 'id order_id kind refunded_on amount_cents reference actor at paid_at paid_by payment_ref',
      },
      withdrawals: {
        heading: 'Withdrawals',
        person: 'email',
        // One declared for this person's order under another address is about their order too.
        via: { order_id: 'orders' },
        names: 'name',
        by: 'handled_by',
        text: 'scope',
        show: 'id order_id order_ref name email scope received_at handled_at handled_by',
        acted: 'id handled_at handled_by',
      },
      mails_sent: { none: 'that a confirmation went out, by order number; PS-03 answers for the mail itself' },
      shop_settings: { heading: 'Shop settings changed', by: 'actor', show: 'id actor at', omit: { data: 'the shop\'s own particulars and texts' } },
      sessions: {
        heading: 'Sign-ins to the shop\'s administration',
        person: 'subject',
        show: 'subject created_at expires_at revoked_at',
        omit: { id: 'a key to the session' },
      },
      categories: { none: 'groups of articles', notPersonal: 'name' },
      products: { none: 'articles for sale', notPersonal: 'name' },
      carts: { none: 'a cart belongs to a browser; nobody has said yet who they are' },
      cart_lines: { none: 'a cart belongs to a browser; nobody has said yet who they are' },
      order_counters: { none: 'a counter' },
    },
    notes: ['A cart that was never ordered is not tied to a person, and goes by itself.'],
  };
}
