import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). A contact is
 * certain by their address; the company they work for is not data about them.
 */
export function subjectRules(): SubjectRules {
  return {
    holds: 'Contacts with their particulars, the deals they are the contact for, and the calls, mails, meetings and notes about them. Of staff: the deals and follow-ups they look after and what they moved.',
    tables: {
      companies: { heading: 'Company record', party: 'party_id', names: 'name', text: 'notes', show: 'id name domain notes created_at party_id' },
      contacts: { heading: 'Contact record', person: 'email', names: 'name', show: 'id name email phone title company_id created_at' },
      deals: {
        heading: 'Deals',
        via: { primary_contact_id: 'contacts', company_id: 'companies' },
        text: 'note',
        show: 'id title company_id primary_contact_id value_cents stage note created_at',
      },
      deal_stage_events: { heading: 'How the deals went', via: { deal_id: 'deals' }, by: 'actor', text: 'note', show: 'id deal_id from_stage to_stage kind note created_at actor' },
      deal_assignments: { heading: 'Who looked after a deal', via: { deal_id: 'deals' }, by: 'owner actor', show: 'id deal_id owner actor created_at' },
      activities: {
        heading: 'Calls, mails, meetings and notes',
        via: { contact_id: 'contacts', deal_id: 'deals' },
        by: 'owner',
        text: 'subject body',
        show: 'id type subject body contact_id deal_id due_date done done_at created_at owner',
        acted: 'id type due_date done done_at created_at owner',
      },
    },
  };
}
