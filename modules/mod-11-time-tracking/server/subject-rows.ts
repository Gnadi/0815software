import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). Everything
 * hangs on the employee, and the employee on their work address.
 */
const SETTINGS = 'how the module is set up, not data about a person';
const PHONE = 'a key that keeps a phone from sending the same thing twice';

export function subjectRules(): SubjectRules {
  return {
    holds: 'Employees: their hours, absences, flexitime and working-time models, the tasks given to them, their expenses with receipts and the account these are paid to. Of staff: what they entered or decided for others.',
    tables: {
      employees: { heading: 'Employee record', person: 'email', names: 'name', show: 'id name email created_at left_on' },
      time_entries: {
        heading: 'Hours',
        via: { employee_id: 'employees' },
        text: 'note',
        show: 'id employee_id project_id task_id entry_date minutes billable note created_at timer_started_at timer_stopped_at timer_capped',
        omit: { client_id: PHONE },
      },
      time_entry_events: { heading: 'Changes to the hours', via: { employee_id: 'employees' }, by: 'actor', show: 'id entry_id employee_id action before after actor created_at', acted: 'id entry_id action actor created_at' },
      timesheets: { heading: 'Weeks', via: { employee_id: 'employees' }, show: 'id employee_id week_start status updated_at' },
      timesheet_events: {
        heading: 'Weeks submitted and approved',
        via: { employee_id: 'employees' },
        by: 'actor',
        text: 'note',
        show: 'id employee_id week_start action from_status to_status actor note created_at',
      },
      timers: { heading: 'Running timer', via: { employee_id: 'employees' }, by: 'started_by', show: 'id employee_id project_id task_id note billable started_at started_by', acted: 'id started_at started_by' },
      timer_events: { heading: 'Timers', via: { employee_id: 'employees' }, by: 'actor', show: 'id employee_id kind project_id task_id started_at minutes entry_id capped actor at', acted: 'id kind actor at' },
      tasks: { heading: 'Tasks', via: { assignee_id: 'employees' }, text: 'description', show: 'id project_id name active status assignee_id due_date estimate_minutes milestone_id description' },
      task_events: { heading: 'What happened to the tasks', via: { task_id: 'tasks' }, by: 'actor', text: 'note', show: 'id task_id from_status to_status actor note at' },
      flex_entries: { heading: 'Flexitime', via: { employee_id: 'employees' }, by: 'actor', text: 'note', show: 'id employee_id kind minutes effective_date note actor created_at', acted: 'id employee_id actor created_at' },
      work_schedules: {
        heading: 'Working-time models',
        via: { employee_id: 'employees' },
        by: 'actor',
        text: 'note',
        show: 'id employee_id valid_from weekly_minutes work_days note actor created_at removed',
        acted: 'id employee_id actor created_at',
      },
      leave_entitlements: { heading: 'Leave entitlement', via: { employee_id: 'employees' }, by: 'actor', text: 'note', show: 'id employee_id year kind days note actor created_at', acted: 'id employee_id actor created_at' },
      // What kind of absence it was can be health data of the employee: not in the answer to whoever decided on it.
      leave_requests: {
        heading: 'Absences',
        via: { employee_id: 'employees' },
        by: 'created_by decided_by',
        text: 'note decision_note',
        show: 'id employee_id type start_date end_date half_day note status created_by created_at decided_by decided_at decision_note',
        acted: 'id created_by created_at decided_by decided_at',
      },
      leave_events: {
        heading: 'What happened to the absences',
        via: { request_id: 'leave_requests' },
        by: 'actor',
        text: 'note',
        show: 'id request_id type actor note at',
        acted: 'id request_id actor at',
      },
      reminders_sent: { heading: 'Reminders sent', person: 'to_address', via: { employee_id: 'employees' }, show: 'id kind employee_id ref to_address channel sent_at' },
      expense_trips: {
        heading: 'Business trips',
        via: { employee_id: 'employees' },
        by: 'created_by',
        text: 'purpose note',
        show: 'id employee_id purpose destination country start_local end_local border_out border_in meals nights_flat project_id note created_by created_at updated_at',
        acted: 'id employee_id created_by created_at',
        omit: { client_id: PHONE },
      },
      expense_mileage: {
        heading: 'Drives',
        via: { employee_id: 'employees' },
        by: 'created_by',
        text: 'purpose',
        show: 'id employee_id trip_id travel_date from_place to_place purpose km_tenths vehicle passengers created_by created_at updated_at',
        acted: 'id employee_id created_by created_at',
        omit: { client_id: PHONE },
      },
      expense_receipts: {
        heading: 'Receipts',
        via: { employee_id: 'employees' },
        by: 'created_by',
        text: 'description',
        show: 'id employee_id trip_id receipt_date merchant category description gross_cents vat_lines paid_by source rksv_code rksv_key project_id created_by created_at updated_at',
        acted: 'id employee_id created_by created_at',
        omit: { client_id: PHONE },
      },
      expense_files: {
        heading: 'Pictures of the receipts',
        via: { receipt_id: 'expense_receipts' },
        by: 'created_by',
        show: 'id receipt_id content_type size_bytes sha256 created_by created_at',
        file: { name: 'id', from: 'data' },
      },
      expense_claims: {
        heading: 'Expense claims',
        via: { employee_id: 'employees' },
        by: 'submitted_by decided_by',
        text: 'title decision_note',
        show: 'id number employee_id title status submitted_by submitted_at decided_by decided_at decision_note rates_known per_diem_mode timezone payout_mode handed_over_ref paid_at paid_ref',
        acted: 'id number submitted_by submitted_at decided_by decided_at',
        omit: { client_id: PHONE },
      },
      expense_claim_items: { heading: 'What the claims contain', via: { claim_id: 'expense_claims' }, show: 'claim_id item_type item_id' },
      expense_claim_events: { heading: 'What happened to the claims', via: { claim_id: 'expense_claims' }, by: 'actor', text: 'note', show: 'id claim_id type actor note total_cents at' },
      expense_bank_accounts: {
        heading: 'Account expenses are paid to',
        via: { employee_id: 'employees' },
        iban: 'iban',
        by: 'actor',
        names: 'holder',
        show: 'id employee_id holder iban bic actor created_at',
        acted: 'id employee_id actor created_at',
      },
      project_rates: { heading: 'Hourly rates set', by: 'actor', show: 'id project_id valid_from rate_cents actor created_at', acted: 'id project_id actor created_at' },
      expense_rates: { heading: 'Expense rates set', by: 'actor', show: 'id kind country valid_from amount_cents basis preset actor created_at', acted: 'id kind actor created_at' },
      timer_settings: { heading: 'Settings changed', by: 'updated_by', show: 'id updated_at updated_by', omit: { settings: SETTINGS } },
      leave_settings: { heading: 'Settings changed', by: 'updated_by', show: 'id updated_at updated_by', omit: { settings: SETTINGS } },
      expense_settings: { heading: 'Settings changed', by: 'updated_by', show: 'id updated_at updated_by', omit: { settings: SETTINGS } },
      projects: { none: 'the projects of the company; one named after a person is found by the search', notPersonal: 'name' },
      milestones: { none: 'dates of the projects', notPersonal: 'name' },
    },
  };
}
