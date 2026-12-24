import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). An application
 * has no field for a person: whoever is in its notes is found by the search.
 */
export function subjectRules(): SubjectRules {
  return {
    holds: 'Of staff: who moved an application or corrected an award. An application has no field for a person; one named in its notes is listed to be looked at.',
    tables: {
      application_events: {
        heading: 'What was done with applications',
        by: 'actor',
        show: 'id application_id type from_status to_status actor note approved_amount_cents created_at',
      },
      award_corrections: {
        heading: 'Awards corrected',
        by: 'actor',
        show: 'id application_id kind amount_cents disbursement_id correction_id effective_on reason actor created_at',
      },
      programs: { none: 'funding programmes', notPersonal: 'name' },
      applications: { none: 'the company\'s own applications' },
      disbursements: { none: 'money the company received' },
      obligations: { none: 'reports the company owes' },
      application_counters: { none: 'a counter' },
    },
  };
}
