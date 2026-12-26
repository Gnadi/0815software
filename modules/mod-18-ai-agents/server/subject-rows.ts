import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). A run reads
 * other modules with its person's rights, so what it read and wrote is about
 * customers and colleagues as much as about them: that it ran is theirs, the
 * content is for a human to decide on.
 */
export function subjectRules(): SubjectRules {
  /** Theirs to read in the module; what may leave it is another question. */
  const work = 'read or written by an agent with this person\'s rights: it is about customers and colleagues too. They can open it in the module; decide what may be handed out';
  return {
    holds: 'Of staff: the agents they built, when these ran for them, with which files and connections, and what they decided. Not in the answer: the content of runs and reports.',
    tables: {
      agents: { heading: 'Agents built', person: 'owner', by: 'withdrawn_by', text: 'definition', show: 'id owner visibility version definition withdrawn_at withdrawn_by created_at updated_at', acted: 'id withdrawn_at withdrawn_by' },
      agent_versions: { heading: 'Versions of the agents', via: { agent_id: 'agents' }, by: 'created_by', show: 'agent_id version definition created_at created_by', acted: 'agent_id version created_at created_by' },
      agent_events: { heading: 'What happened to the agents', via: { agent_id: 'agents' }, by: 'actor', text: 'detail', show: 'id agent_id type detail actor at' },
      executions: { heading: 'Agents switched on', person: 'person', show: 'id agent_id person version schedule schedule_since paused created_at' },
      runs: { heading: 'Runs', person: 'person', show: 'id execution_id agent_id version person trigger scheduled_for created_at' },
      run_events: { heading: 'How the runs went', via: { run_id: 'runs' }, by: 'actor', show: 'id run_id type reason actor at' },
      run_steps: {
        heading: 'Steps of the runs',
        via: { run_id: 'runs' },
        show: 'id run_id seq kind name prompt_tokens completion_tokens cost_microcents at',
        omit: { input: work, output: work },
      },
      run_causes: { heading: 'What started the runs', via: { run_id: 'runs' }, show: 'run_id event_type module action resource at ref' },
      run_pauses: { heading: 'Runs waiting', via: { run_id: 'runs' }, show: 'run_id created_at', omit: { state: work } },
      run_checks: { heading: 'Checks', via: { run_id: 'runs' }, show: 'id run_id step result at', omit: { note: work, screenshot: work } },
      run_files: { heading: 'Files the runs brought', via: { run_id: 'runs' }, show: 'id run_id name type size sha256 created_at', omit: { content: work } },
      execution_files: {
        heading: 'Files given to an agent',
        via: { execution_id: 'executions' },
        by: 'added_by',
        show: 'id execution_id name type size sha256 added_by created_at',
        file: { name: 'name', from: 'content' },
      },
      execution_delegations: {
        heading: 'Modules an agent may read for them',
        person: 'person',
        show: 'execution_id person modules created_at',
        omit: { delegation_id: 'names a key', token: 'a key' },
      },
      reports: {
        heading: 'Reports',
        person: 'owner',
        show: 'id run_id agent_id owner title visibility shared_with kept created_at',
        view: { shared_with: (list, isThem) => (Array.isArray(list) ? list.map((who) => (isThem(who) ? who : '(another person)')) : null) },
        omit: { content: work },
      },
      report_events: {
        heading: 'What happened to the reports',
        via: { report_id: 'reports' },
        by: 'actor',
        show: 'id report_id type actor at',
        omit: { detail: 'can name whom a report was shared with' },
      },
      proposals: {
        heading: 'Changes an agent proposed to them',
        person: 'person',
        show: 'id run_id person action title created_at',
        omit: { arguments: work, final_arguments: work },
      },
      proposal_events: { heading: 'What they decided', via: { proposal_id: 'proposals' }, by: 'actor', show: 'id proposal_id type actor at', omit: { detail: work } },
      proposal_contents: { heading: 'What a change was about', via: { event_id: 'proposal_events' }, show: 'event_id', omit: { content: work } },
      stack_delegations: {
        heading: 'Modules their AI apps may read for them',
        person: 'person',
        show: 'person modules created_at',
        omit: { delegation_id: 'names a key', token: 'a key' },
      },
      stack_app_requests: { heading: 'AI apps tried that are not allowed', person: 'last_person', show: 'client_id client_name first_at last_at attempts last_person' },
      stack_settings_history: { heading: 'Settings for AI apps of the stack changed', by: 'actor', show: 'id at actor change', acted: 'id at actor change' },
      stack_settings: { none: 'one row of settings; who changed them is in stack_settings_history', notPersonal: 'updated_by' },
      agent_module_history: { heading: 'Modules opened to agents', by: 'actor', show: 'id at actor slug enabled', acted: 'id at actor slug enabled' },
      agent_modules: { none: 'which modules agents may use; who decided is in agent_module_history', notPersonal: 'enabled_by' },
      event_subscriptions: { none: 'which events start agents' },
    },
    notes: ['Runs older than RUN_RETENTION_DAYS have lost their content already; that they ran is kept.'],
  };
}
