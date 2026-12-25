import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). A customer
 * is certain by address or PS-11 party. A creditor has neither here: they are
 * certain by the account they are paid to, which the operator has to name.
 */
const SETTINGS = 'how the module is set up, not data about a person';
const MAILBOX = 'where the mail lies in the mailbox';

export function subjectRules(): SubjectRules {
  return {
    holds: 'Customers with their invoices, payments, reminders and the documents issued to them; creditors with their account, bills and transfers; people who mailed a bill in. Of staff: what they entered, sent and approved.',
    tables: {
      customers: {
        heading: 'Customer record',
        person: 'email',
        party: 'party_id',
        names: 'name',
        show: 'id name email vat_id address created_at party_id street postcode city country_code buyer_reference einvoice_address debtor_account supplier_number registration einvoice_format',
      },
      invoices: {
        heading: 'Invoices',
        via: { customer_id: 'customers' },
        by: 'cancelled_by',
        text: 'note cancellation_reason',
        show:
          'id number customer_id status issue_date due_date payment_terms_days note cancelled_at cancellation_reason created_at origin_offer_number delivers_offer_number buyer_reference delivery_date ' +
          'tax_exemption_category tax_exemption_reason seller_snapshot buyer_snapshot line_rounding period_start period_end cancelled_on cancelled_by language',
        acted: 'id number cancelled_at cancelled_by',
      },
      invoice_lines: { heading: 'What was billed', via: { invoice_id: 'invoices' }, show: 'id invoice_id position description quantity unit_price_cents vat_rate unit' },
      payments: { heading: 'Payments received', via: { invoice_id: 'invoices' }, by: 'actor', text: 'note', show: 'id invoice_id date amount_cents note created_at external_ref attempt actor' },
      payment_reversals: { heading: 'Payments taken back', via: { payment_id: 'payments' }, by: 'actor', text: 'reason', show: 'id payment_id kind date amount_cents reason actor created_at' },
      online_payments: {
        heading: 'Online payments',
        via: { invoice_id: 'invoices' },
        by: 'started_by',
        show: 'id invoice_id intent_id public_id amount_cents started_by started_at status checked_at problem',
      },
      credit_notes: { heading: 'Credit notes', via: { invoice_id: 'invoices' }, by: 'actor', text: 'reason', show: 'id invoice_id seq number issue_date reason actor created_at' },
      credit_note_lines: { heading: 'What was credited', via: { credit_note_id: 'credit_notes' }, show: 'id credit_note_id position description quantity unit_price_cents vat_rate unit' },
      credit_note_vat_rounding: { heading: 'Rounding of credit notes', via: { credit_note_id: 'credit_notes' }, show: 'credit_note_id vat_rate cents' },
      dunning_notices: {
        heading: 'Payment reminders',
        via: { invoice_id: 'invoices' },
        by: 'actor',
        show:
          'id invoice_id level level_name issued_on days_overdue open_cents fee_cents interest_rate_percent interest_cents text actor created_at seller_snapshot buyer_snapshot',
        acted: 'id invoice_id level issued_on actor created_at',
      },
      recurring_invoices: {
        heading: 'Recurring invoices',
        via: { customer_id: 'customers' },
        by: 'created_by',
        show: 'id name customer_id interval start_date end_date active draft created_at created_by',
        acted: 'id created_at created_by',
      },
      recurring_runs: { heading: 'Invoices made from a recurring one', via: { template_id: 'recurring_invoices' }, by: 'actor', show: 'template_id period_start period_end invoice_id created_at actor' },
      issued_documents: {
        heading: 'Documents as issued',
        via: { invoice_id: 'invoices' },
        by: 'created_by',
        show: 'id invoice_id document format number filename content_type sha256 renderer created_at created_by',
        file: { name: 'filename', from: 'content' },
      },
      archive_deliveries: {
        heading: 'Copies in the archive',
        via: { issued_document_id: 'issued_documents' },
        show: 'issued_document_id archived_at attempts last_attempt_at last_error retain_until',
      },
      creditors: { heading: 'Creditor record', iban: 'iban', names: 'name', text: 'note', show: 'id name iban bic note created_at' },
      creditor_history: { heading: 'Changes to the creditor record', via: { creditor_id: 'creditors' }, by: 'actor', show: 'id creditor_id event field old_value new_value actor at' },
      bills: {
        heading: 'Bills',
        via: { creditor_id: 'creditors' },
        text: 'note',
        show:
          'id creditor_id reference remittance amount_cents issue_date due_date note paid_at cancelled_at created_at po_number net_cents expense_claim expense_reported_at read_from document_sha256',
      },
      bill_lines: { heading: 'What the bills say', via: { bill_id: 'bills' }, show: 'id bill_id position description item_id quantity unit_code unit_price_cents net_cents vat_rate' },
      bill_documents: {
        heading: 'Bills as they arrived',
        via: { bill_id: 'bills' },
        by: 'created_by',
        show: 'id bill_id filename content_type sha256 size created_at created_by',
        file: { name: 'filename', from: 'content' },
      },
      bill_match_checks: {
        heading: 'Bills compared with the order',
        via: { bill_id: 'bills' },
        by: 'actor',
        show: 'id bill_id result message ordered_cents received_cents invoiced_cents tolerance_cents actor checked_at line_issues lines supplier_name creditor_id supplier_differs',
        acted: 'id bill_id actor checked_at',
      },
      bill_match_releases: { heading: 'Bills released for payment', via: { bill_id: 'bills' }, by: 'actor', text: 'reason', show: 'id bill_id check_id reason actor at' },
      payment_run_items: {
        heading: 'Transfers',
        iban: 'creditor_iban',
        via: { bill_id: 'bills' },
        names: 'creditor_name',
        show: 'id run_id bill_id position end_to_end_id amount_cents creditor_name creditor_iban creditor_bic remittance active bank_status bank_message',
      },
      // A run pays many people: theirs is the line above, the run is shown to whoever made it.
      payment_runs: {
        heading: 'Payment runs',
        by: 'created_by',
        show:
          'id message_id execution_date batch_booking debtor_name debtor_iban debtor_bic created_by executed_at discarded_at created_at banking_order_id submitted_at rejected_at bank_status bank_message ' +
          'submission_started_at pain_version debtor_address category_purpose remittance_checked',
        acted: 'id message_id execution_date created_by created_at',
      },
      incoming_mails: {
        heading: 'Mails with a bill',
        person: 'from_address',
        names: 'from_name',
        text: 'subject',
        show: 'id message_id from_name from_address subject sent_at received_at left_out',
        omit: { dedupe_key: 'keeps a mail from being taken twice', connection_id: MAILBOX, uidvalidity: MAILBOX, uid: MAILBOX },
      },
      incoming_documents: {
        heading: 'Files of these mails',
        via: { mail_id: 'incoming_mails' },
        show: 'id mail_id filename content_type sha256 size received_at',
        file: { name: 'filename', from: 'content' },
      },
      incoming_decisions: { heading: 'What became of these files', via: { document_id: 'incoming_documents' }, by: 'actor', text: 'reason', show: 'id document_id decision bill_id reason actor at' },
      source_reports: { heading: 'Invoices reported back to their origin', via: { invoice_id: 'invoices' }, by: 'actor', show: 'id source number action invoice_id actor created_at sent_at problem' },
      bill_reading_settings: { heading: 'Settings changed', by: 'updated_by', show: 'id updated_at updated_by', omit: { settings: SETTINGS } },
      dunning_settings: { heading: 'Settings changed', by: 'updated_by', show: 'id updated_at updated_by', omit: { settings: SETTINGS } },
      accounting_settings: { heading: 'Settings changed', by: 'updated_by', show: 'id updated_at updated_by', omit: { settings: SETTINGS } },
      seller_settings: { heading: 'Settings changed', by: 'updated_by', show: 'id updated_at updated_by', omit: { settings: SETTINGS } },
      bill_mailbox_settings: { heading: 'Settings changed', by: 'updated_by', show: 'id updated_at updated_by', omit: { settings: SETTINGS } },
      invoice_counters: { none: 'a counter' },
    },
    notes: ['A creditor has no e-mail address here. Someone the company pays is found by their account only: give the IBAN.'],
  };
}
