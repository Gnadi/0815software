/**
 * Raise the number with every change of the schema in db.ts, once per release:
 * a build refuses a database with a higher one (server/schema.ts).
 * test/schema-version.test.ts says when, and what the hash has become.
 */
export const SCHEMA_VERSION = 1;
export const SCHEMA_HASH = '798b8d62c3795360';
