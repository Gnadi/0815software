import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). Everything
 * hangs on the employee, and the employee on their work address.
 */
export function subjectRules(): SubjectRules {
  return {
    holds: 'Employees: their entry in the directory, their private contact data, what they asked to have changed and what was, their last day, and the checklist of their first ones. Of staff: what they changed for others.',
    tables: {
      employees: {
        heading: 'Employee record',
        person: 'email',
        names: 'name',
        others: 'manager_id',
        show: 'id name email job_title department_id manager_id phone location start_date last_day created_at',
      },
      // The emergency contact is somebody else, and it was this person who named them.
      employee_private: {
        heading: 'Private contact data',
        via: { employee_id: 'employees' },
        by: 'updated_by',
        show: 'employee_id private_phone address emergency_name emergency_relation emergency_phone updated_at updated_by',
        acted: 'employee_id updated_at updated_by',
      },
      profile_requests: {
        heading: 'Changes asked for',
        via: { employee_id: 'employees' },
        by: 'requested_by decided_by',
        text: 'reason decision_note',
        show: 'id employee_id field proposed reason status requested_by requested_at decided_by decided_at decision_note',
        acted: 'id employee_id status requested_by requested_at decided_by decided_at',
      },
      profile_changes: { heading: 'Changes made', via: { employee_id: 'employees' }, by: 'actor', show: 'id employee_id field via request_id actor at' },
      employment_events: {
        heading: 'Last working day as entered',
        via: { employee_id: 'employees' },
        by: 'actor',
        show: 'id employee_id previous last_day actor at',
        acted: 'id employee_id actor at',
      },
      last_day_reports: { heading: 'Last working day told to time tracking', via: { employee_id: 'employees' }, show: 'employee_id event_id state problem booked booked_last asked_at' },
      onboarding_checklists: { heading: 'First days', via: { employee_id: 'employees' }, show: 'employee_id account_created hardware_issued intro_meeting_booked' },
      departments: { none: 'parts of the company', notPersonal: 'name' },
    },
  };
}
