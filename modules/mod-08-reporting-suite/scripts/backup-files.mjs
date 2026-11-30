/**
 * The directories scripts/backup.mjs copies beside the database snapshot —
 * the only part of the backup that is this module's own (backup.mjs itself is
 * a copy-in). Generated exports live on disk under EXPORTS_DIR, not in the
 * database. deploy/test/backup.test.ts holds this list to the registry's
 * `*_DIR` variables.
 */
export const FILE_DIRS = ['EXPORTS_DIR'];
