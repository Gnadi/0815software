import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). Everything
 * here is one person's own arrangement.
 */
export function subjectRules(): SubjectRules {
  return {
    holds: 'Of staff: how they arranged their boards. What the boards show is read from the other modules and not kept.',
    tables: {
      boards: { heading: 'Boards', person: 'owner', show: 'id owner name position created_at' },
      widgets: { heading: 'What is on the boards', via: { board_id: 'boards' }, show: 'id board_id kind module_id widget_key x y w h' },
      preferences: { heading: 'Preferences', person: 'owner', show: 'owner active_board context' },
    },
  };
}
