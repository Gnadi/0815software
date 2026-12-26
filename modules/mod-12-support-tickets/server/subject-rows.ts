import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). A requester is
 * certain by the address their ticket answers to. An internal note was never
 * meant for them, and may say more about others than about them: it is listed
 * for a human to read, and its files with it.
 */
const SETTINGS = 'how the module is set up, not data about a person';
const MAILBOX = 'where the mail lies in the mailbox';

/** An event names people inside its payload, too: who a ticket was given to, who else wrote. */
const NAMED = ['assignee_name', 'other_sender'];
function withoutOthers(payload: unknown, isThem: (v: unknown) => boolean): unknown {
  if (typeof payload !== 'object' || payload === null) return payload;
  return Object.fromEntries(Object.entries(payload).map(([key, value]) => [key, NAMED.includes(key) && value !== null && !isThem(value) ? '(another person)' : value]));
}

export function subjectRules(): SubjectRules {
  return {
    holds: 'Requesters: their tickets with everything sent both ways, the files, their ratings and the mails taken over from the mailbox. Of staff: their entry as an agent and what they did on a ticket.',
    tables: {
      agents: { heading: 'Agent', person: 'email', names: 'name', show: 'id name email created_at' },
      tickets: {
        heading: 'Tickets',
        person: 'requester_email',
        names: 'requester_name',
        by: 'erased_by',
        text: 'subject body',
        show: 'id ref requester_name requester_email subject body created_at erased_at erased_by',
        acted: 'id ref erased_at erased_by',
      },
      ticket_events: {
        heading: 'What happened on the tickets',
        via: { ticket_id: 'tickets' },
        by: 'actor',
        text: 'payload',
        show: 'id ticket_id type actor actor_type visibility payload created_at',
        acted: 'id ticket_id type actor actor_type visibility created_at',
        hold: { if: (row) => row.visibility === 'internal', why: 'an internal note: read it, and hand out what it says about this person without what it says about others' },
        view: { payload: withoutOthers },
      },
      attachments: {
        heading: 'Files on the tickets',
        via: { ticket_id: 'tickets', event_id: 'ticket_events' },
        show: 'id ticket_id event_id filename content_type size sha256 created_at',
        file: { name: 'filename', from: 'content' },
      },
      csat_ratings: { heading: 'Ratings', via: { ticket_id: 'tickets' }, show: 'id ticket_id resolution_event_id score comment created_at' },
      mail_ingests: {
        heading: 'Mails taken over from the mailbox',
        person: 'from_address',
        via: { ticket_ref: 'tickets.ref' },
        others: 'from_address',
        show: 'id message_id from_address subject action reason ticket_ref received_at',
        omit: { dedupe_key: 'keeps a mail from being taken twice', connection_id: MAILBOX, uid: MAILBOX },
      },
      canned_responses: { heading: 'Reply templates', by: 'created_by updated_by', show: 'id title body active created_by created_at updated_by updated_at', acted: 'id title created_by created_at updated_by updated_at' },
      sla_policies: { heading: 'Response times set', by: 'created_by', show: 'id created_by created_at', omit: { policy: SETTINGS } },
      helpdesk_settings: { heading: 'Settings changed', by: 'updated_by', show: 'id updated_at updated_by', omit: { settings: SETTINGS } },
      files_to_delete: { none: 'copies in PS-06 on their way out, after somebody was erased' },
      ticket_counters: { none: 'a counter' },
    },
  };
}
