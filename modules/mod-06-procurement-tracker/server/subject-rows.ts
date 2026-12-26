import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). A supplier
 * is certain by the address of their contact or their PS-11 party.
 */
const SETTINGS = 'how the module is set up, not data about a person';

export function subjectRules(): SubjectRules {
  return {
    holds: 'Suppliers with their contact person, the quotes they gave and the orders they got. Of staff: what they submitted, approved and received.',
    tables: {
      suppliers: { heading: 'Supplier record', person: 'email', party: 'party_id', names: 'name contact', text: 'notes', show: 'id name contact email notes created_at party_id' },
      rfq_invitations: { heading: 'Requests for quotation sent to them', via: { supplier_id: 'suppliers' }, show: 'id rfq_id supplier_id created_at' },
      rfqs: {
        heading: 'Requests for quotation they won',
        via: { awarded_supplier_id: 'suppliers' },
        show: 'id title status due_date note awarded_supplier_id awarded_po_id awarded_at closed_at created_at',
      },
      rfq_lines: { heading: 'What was asked for', via: { rfq_id: 'rfqs' }, show: 'id rfq_id position description quantity unit' },
      quotes: { heading: 'Quotes', via: { supplier_id: 'suppliers' }, text: 'note', show: 'id rfq_id supplier_id valid_until note created_at' },
      quote_lines: { heading: 'What was quoted', via: { quote_id: 'quotes' }, show: 'id quote_id rfq_line_id unit_price_cents' },
      purchase_orders: {
        heading: 'Purchase orders',
        via: { supplier_id: 'suppliers' },
        text: 'note',
        show: 'id number supplier_id rfq_id status submission_no note ordered_at closed_at created_at',
      },
      po_lines: { heading: 'What was ordered', via: { po_id: 'purchase_orders' }, show: 'id po_id position description quantity unit unit_price_cents sku' },
      po_submissions: { heading: 'Orders submitted for approval', via: { po_id: 'purchase_orders' }, by: 'submitted_by', show: 'id po_id submission_no total_cents required_tiers created_at submitted_by' },
      approvals: { heading: 'Approvals', via: { po_id: 'purchase_orders' }, by: 'approver', text: 'note', show: 'id po_id submission_no tier decision approver note created_at' },
      goods_receipts: {
        heading: 'Goods received',
        via: { po_id: 'purchase_orders' },
        by: 'actor',
        text: 'note',
        show: 'id po_id number kind received_on note actor created_at stock_status stock_error stock_warehouse',
        acted: 'id po_id number kind actor created_at',
      },
      goods_receipt_lines: { heading: 'What was received', via: { receipt_id: 'goods_receipts' }, show: 'id receipt_id po_line_id quantity' },
      procurement_settings: { heading: 'Settings changed', by: 'updated_by', show: 'id updated_at updated_by', omit: { settings: SETTINGS } },
      po_counters: { none: 'a counter' },
    },
  };
}
