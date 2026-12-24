import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). The figures
 * the reports read are in the modules they read them from, and those answer.
 */
export function subjectRules(): SubjectRules {
  return {
    holds: 'Of staff: which exports they scheduled, which figures they watch, and what they changed. The figures in the reports belong to the modules they are read from.',
    tables: {
      report_alerts: { heading: 'Figures watched', person: 'owner', show: 'id report_id column_name op threshold owner created_at last_value' },
      report_alert_hits: { heading: 'When a watched figure crossed its limit', via: { alert_id: 'report_alerts' }, show: 'id alert_id run_id value created_at' },
      schedules: { heading: 'Scheduled exports', by: 'created_by', show: 'id report_id interval format enabled param_values last_run_at created_at created_by' },
      report_settings: { heading: 'Settings changed', by: 'updated_by', show: 'id timezone updated_by updated_at' },
      reports: { none: 'queries over other modules\' data', notPersonal: 'name' },
      charts: { none: 'how a report is drawn', notPersonal: 'name x_column y_column series_column' },
      runs: { none: 'that a report ran, and with which values; a value that is a name is found by the search' },
    },
    notes: ['Files exported from reports hold whatever the report selected, this person among it perhaps. They are copies: the module the data comes from answers for it. The files are deleted after EXPORT_RETENTION_DAYS.'],
  };
}
