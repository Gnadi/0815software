import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). Every table needs a rule
 * and every column a decision; test/subject-export.test.ts names what has none.
 * A table with customers or employees in it says how they are recognised:
 * `person` for the column with their address, `via` for what hangs on such a row.
 */
export function subjectRules(): SubjectRules {
  return {
    holds: 'Nobody from outside. Of staff: what they did to an item.',
    tables: {
      items: { none: 'items name nobody of their own; what is typed into title and notes is searched' },
      item_events: { heading: 'What happened to the items', by: 'actor', show: 'id item_id type actor at' },
    },
  };
}
