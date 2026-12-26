import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). A customer
 * is certain by address or PS-11 party; their offers hang on them.
 */
export function subjectRules(): SubjectRules {
  return {
    holds: 'Customers and their contact persons, the offers made to them and what became of those. Of staff: what they did with an offer.',
    tables: {
      customers: { heading: 'Customer record', person: 'email', party: 'party_id', names: 'name contact_person', show: 'id name contact_person email vat_id address archived_at created_at party_id' },
      offers: {
        heading: 'Offers',
        via: { customer_id: 'customers' },
        text: 'intro',
        show: 'id number customer_id title status valid_until intro terms sent_at supersedes_id created_at origin_reference recipient sender language',
      },
      offer_lines: { heading: 'What was offered', via: { offer_id: 'offers' }, show: 'id offer_id position description quantity unit_price_cents vat_rate discount_percent' },
      offer_events: { heading: 'What happened to the offers', via: { offer_id: 'offers' }, by: 'actor', text: 'note', show: 'id offer_id event actor note created_at' },
      offer_followups: { heading: 'What followed from an offer', via: { offer_id: 'offers' }, by: 'actor', show: 'id offer_id kind reference actor created_at' },
      offer_counters: { none: 'a counter' },
    },
  };
}
