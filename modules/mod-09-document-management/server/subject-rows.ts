import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). What a
 * document SAYS about a person nobody can tell from a table: its text is
 * searched, and the documents found are listed for a human to open.
 */
export function subjectRules(): SubjectRules {
  return {
    holds: 'Users: their account, the matters they belong to and what they did. Documents can say anything about anybody: those whose text or title names this person are listed to be looked at, not exported.',
    tables: {
      users: {
        heading: 'User account',
        person: 'username',
        names: 'name',
        show: 'id username name role created_at disabled_at',
        omit: {
          password_hash: 'a check value of the password, not the password; handing it out would only help somebody guess it',
          token_version: 'a counter that ends old sign-ins',
        },
      },
      user_events: { heading: 'What was done to the account', via: { user_id: 'users' }, by: 'actor_id>users', show: 'id user_id kind detail actor_id at' },
      matter_members: { heading: 'Matters this person may open', via: { user_id: 'users' }, show: 'id matter_id user_id role created_at' },
      matters: { heading: 'Matters opened', by: 'created_by>users', show: 'id key name description created_by created_at retention_class_id', acted: 'id key created_by created_at' },
      documents: {
        heading: 'Documents filed',
        by: 'created_by>users legal_hold_by>users deleted_by>users',
        show: 'id matter_id title created_by created_at deleted_at retention_class_id document_date legal_hold_reason legal_hold_by legal_hold_at deleted_by',
      },
      document_versions: {
        heading: 'Versions uploaded',
        by: 'uploaded_by>users',
        show: 'id document_id version_no size_bytes sha256 content_type filename uploaded_by uploaded_at',
        acted: 'id document_id version_no size_bytes uploaded_by uploaded_at',
        omit: { storage_path: 'where the file lies on this server' },
      },
      document_events: { heading: 'Decisions about documents', by: 'actor_id>users', show: 'id document_id kind detail actor_id at' },
      share_links: {
        heading: 'Share links made',
        by: 'created_by>users revoked_by>users',
        show: 'id document_id version_no max_downloads expires_at note created_by created_at revoked_at revoked_by',
        omit: { token_hash: 'a check value of the link', password_hash: 'a check value of the link\'s password' },
      },
      share_events: { none: 'that a link was used; by whom is not kept' },
      disposals: {
        heading: 'Documents disposed of',
        by: 'disposed_by>users',
        show: 'id document_id matter_id retention_class years basis document_date retention_end versions bytes sha256 files_removed mirrors disposed_by disposed_at',
      },
      retention_classes: { heading: 'Retention classes maintained', by: 'created_by>users updated_by>users', show: 'id name years basis created_by created_at updated_by updated_at' },
      module_settings: {
        heading: 'Settings changed',
        by: 'updated_by>users',
        show: 'id share_links share_default_days share_max_days share_require_password updated_by updated_at',
      },
      document_tags: { none: 'words a document is found by' },
      version_text: { none: 'the text of a document, which is searched for this person: the document is where to look' },
      document_search: { none: 'the search index: the titles, texts and tags above once more' },
      document_search_data: { none: 'part of the search index' },
      document_search_idx: { none: 'part of the search index' },
      document_search_content: { none: 'part of the search index' },
      document_search_docsize: { none: 'part of the search index' },
      document_search_config: { none: 'part of the search index' },
      mirror_jobs: { none: 'copies that are still to be made' },
      sessions: {
        heading: 'Sign-ins to this module',
        via: { subject: 'users' },
        show: 'subject created_at expires_at revoked_at',
        omit: { id: 'a key to the session' },
      },
    },
    notes: ['A scan or picture without readable text cannot be searched: if this person has a matter here, look into it.'],
  };
}
