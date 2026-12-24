/**
 * What an error that is not the module's own DomainError says to the caller.
 * Without this, everything express or a platform service refuses reads
 * "Internal server error": the person retries in vain, the log fills with
 * stack traces of other people's typing, and an alert on 500s goes off for it.
 *
 * Copied into every module and service (scripts/new-module.mjs GUARDED,
 * deploy/test/service-copies.test.ts); it depends on nothing else here.
 */
export interface RequestError {
  status: number;
  body: { error: string; details?: unknown };
}

/** The answer to give, or null: a fault of ours, to be logged and answered as a 500. */
export function requestError(err: unknown): RequestError | null {
  if (typeof err !== 'object' || err === null) return null;
  const e = err as { name?: unknown; status?: unknown; type?: unknown; message?: unknown; body?: unknown };

  // %E0%A4%A in the address: the router cannot decode it.
  if (err instanceof URIError) return { status: 400, body: { error: 'The address is malformed' } };

  // The body parser names its refusals (`type`); nothing else with a status is one.
  if (typeof e.type === 'string' && typeof e.status === 'number' && e.status >= 400 && e.status < 500) {
    if (e.type === 'entity.too.large') return { status: 413, body: { error: 'The request is too large' } };
    if (e.type === 'entity.parse.failed') return { status: 400, body: { error: 'The request body is not valid JSON' } };
    if (/^(entity|encoding|charset|request)\./.test(e.type)) return { status: e.status, body: { error: `The request cannot be read: ${String(e.message)}` } };
  }

  // A platform service said no (ServiceError in @0815software/platform-clients).
  // By name: a package standing alone may hold a copy of the class of its own.
  if (e.name === 'ServiceError' && typeof e.status === 'number') {
    const details = (e.body as { details?: unknown } | null | undefined)?.details;
    // What is wrong with the request is for the person to read and put right …
    if ([404, 409, 413, 415, 422].includes(e.status)) {
      return { status: e.status, body: { error: String(e.message), ...(details === undefined ? {} : { details }) } };
    }
    // … a refused token or a fault over there is not: that is the operator's.
    console.error(`[platform] a service answered ${e.status}: ${String(e.message)}`);
    return { status: 502, body: { error: `A platform service could not do its part (${e.status}): ${String(e.message)}` } };
  }
  return null;
}

/**
 * The rows of a list in a request. One that is not an object becomes an empty
 * one, so its fields are reported missing like any other row's: `[null]` is a
 * 422, not a crash at the first field read.
 */
export function rowsOf(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((row: unknown) => (typeof row === 'object' && row !== null && !Array.isArray(row) ? (row as Record<string, unknown>) : {}));
}
