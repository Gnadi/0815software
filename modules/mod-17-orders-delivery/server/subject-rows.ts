import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). An order
 * carries its customer frozen on it, so each is certain by its own address.
 */
export function subjectRules(): SubjectRules {
  return {
    holds: 'Customers and their contact persons as they stand on orders and delivery notes. Of staff: what they entered, delivered and cancelled.',
    tables: {
      orders: {
        heading: 'Orders',
        person: 'customer_email',
        party: 'customer_party_id',
        names: 'customer_name customer_contact',
        by: 'created_by',
        text: 'note cancel_reason',
        show:
          'id number status order_date customer_name customer_contact customer_email customer_vat_id customer_address customer_party_id customer_source customer_external_id ' +
          'customer_reference source_reference source_accepted_at note cancelled_at cancel_reason created_at created_by reservation_status reservation_note reservation_at language',
        acted: 'id number created_at created_by',
      },
      order_lines: { heading: 'What was ordered', via: { order_id: 'orders' }, show: 'id order_id position description quantity unit_price_cents discount_percent vat_rate sku' },
      delivery_notes: {
        heading: 'Delivery notes',
        via: { order_id: 'orders' },
        by: 'created_by cancelled_by',
        text: 'note cancel_reason',
        show:
          'id number order_id delivered_on note created_at created_by invoiced_at invoice_reference stock_status stock_warehouse stock_at stock_error cancelled_at cancelled_by ' +
          'cancel_reason stock_returned_at stock_return_error language',
        acted: 'id number created_at created_by cancelled_at cancelled_by',
        omit: { request_key: 'a key that keeps one form from being sent twice' },
      },
      delivery_note_lines: { heading: 'What was delivered', via: { delivery_note_id: 'delivery_notes' }, show: 'delivery_note_id order_line_id quantity' },
      order_events: { heading: 'What happened to the orders', via: { order_id: 'orders' }, by: 'actor', text: 'detail', show: 'id order_id type detail actor at' },
      settings: {
        heading: 'Settings changed',
        by: 'updated_by',
        show: 'id updated_at updated_by',
        omit: { settings: 'how the module is set up, not data about a person' },
      },
      counters: { none: 'a counter' },
    },
  };
}
