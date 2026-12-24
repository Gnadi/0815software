import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). The one
 * person from outside is the supplier with their address; everybody else is
 * staff, with what they booked.
 */
export function subjectRules(): SubjectRules {
  return {
    holds: 'Suppliers with their e-mail address, and what was ordered from them. Of staff: what they booked, reserved and closed.',
    tables: {
      suppliers: { heading: 'Supplier record', person: 'email', names: 'name', show: 'id name email' },
      purchase_orders: {
        heading: 'Purchase orders',
        via: { supplier_id: 'suppliers' },
        by: 'closed_by',
        text: 'close_reason',
        show: 'id po_number supplier_id status created_at closed_at closed_by close_reason',
        acted: 'id po_number closed_at closed_by',
      },
      purchase_order_lines: { heading: 'What was ordered', via: { po_id: 'purchase_orders' }, show: 'id po_id product_id qty_ordered qty_received' },
      movements: { heading: 'Stock movements', by: 'actor', show: 'id product_id warehouse_id type quantity reference note created_at actor', acted: 'id type created_at actor' },
      goods_issues: {
        heading: 'Goods issued',
        by: 'actor cancelled_by',
        show: 'id source reference warehouse_id actor created_at order_reference cancelled_at cancelled_by',
        acted: 'id reference actor created_at cancelled_at cancelled_by',
      },
      goods_receipts: { heading: 'Goods received', by: 'actor', show: 'id source reference warehouse_id actor created_at', acted: 'id reference actor created_at' },
      reservations: {
        heading: 'Reservations',
        by: 'actor released_by',
        show: 'id source reference product_id warehouse_id quantity actor created_at updated_at released_at released_by',
        acted: 'id reference actor created_at updated_at released_at released_by',
      },
      warehouses: { none: 'places goods are kept', notPersonal: 'name' },
      products: { none: 'articles', notPersonal: 'name' },
    },
  };
}
