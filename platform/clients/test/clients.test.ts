import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/http.js';
import {
  AiClient,
  DocumentReadingClient,
  AuditClient,
  BankingClient,
  CustomersClient,
  FilesClient,
  IdentityClient,
  IntegrationClient,
  NotificationClient,
  NumberClient,
  PaymentsClient,
  SearchClient,
  ServiceError,
  WorkflowClient,
} from '../src/index.js';

interface Captured {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/** Build an injected fetch that records the call and returns a canned JSON body. */
function recorder(response: unknown, status = 200): { fetch: FetchLike; calls: Captured[] } {
  const calls: Captured[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, method: init?.method, headers: init?.headers, body: init?.body });
    const raw = JSON.stringify(response);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => raw,
    };
  };
  return { fetch, calls };
}

describe('BaseClient transport', () => {
  it('presents X-Service-Token and forwards an identity token', async () => {
    const { fetch, calls } = recorder({ accepted: true, started: 0 });
    const client = new WorkflowClient({
      baseUrl: 'http://wf:4002/',
      serviceToken: 'svc-secret',
      identityToken: 'ps01-session',
      fetch,
    });
    await client.emit({ type: 'ticket.created', payload: { ref: 'T-1' } });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://wf:4002/api/events'); // trailing slash trimmed
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.headers!['X-Service-Token']).toBe('svc-secret');
    expect(calls[0]!.headers!['Authorization']).toBe('Bearer ps01-session');
    expect(JSON.parse(calls[0]!.body!)).toEqual({ type: 'ticket.created', payload: { ref: 'T-1' } });
  });

  it('omits auth headers when not configured', async () => {
    const { fetch, calls } = recorder({ valid: true });
    const client = new IdentityClient({ baseUrl: 'http://id:4001', fetch });
    await client.verify('tok');
    expect(calls[0]!.headers!['X-Service-Token']).toBeUndefined();
    expect(calls[0]!.headers!['Authorization']).toBeUndefined();
    expect(JSON.parse(calls[0]!.body!)).toEqual({ token: 'tok' });
  });

  it('raises ServiceError with the parsed error message on non-2xx', async () => {
    const { fetch } = recorder({ error: 'nope' }, 422);
    const client = new NotificationClient({ baseUrl: 'http://n', serviceToken: 's', fetch });
    await expect(client.send({ channel: 'email', to: 'a@b.c', body: 'x' })).rejects.toMatchObject({
      name: 'ServiceError',
      status: 422,
      message: 'nope',
    });
    expect(new ServiceError(500, 'm', {})).toBeInstanceOf(Error);
  });
});

describe('IdentityClient.login', () => {
  it('says whose sign-in this is: the end user\'s address as X-Client-IP, beside the service token', async () => {
    const { fetch, calls } = recorder({ token: 't', user: { id: 1, email: 'a@b.c' } });
    const client = new IdentityClient({ baseUrl: 'http://id', serviceToken: 'svc', fetch });
    await client.login('acme', 'a@b.c', 'pw', undefined, { user_agent: 'UA', ip: '203.0.113.7' });
    expect(calls[0]!.headers!['X-Client-IP']).toBe('203.0.113.7');
    expect(calls[0]!.headers!['X-Service-Token']).toBe('svc');
    expect(JSON.parse(calls[0]!.body!).device).toEqual({ user_agent: 'UA', ip: '203.0.113.7' });
  });

  it('sends no X-Client-IP when it knows no address', async () => {
    const { fetch, calls } = recorder({ token: 't', user: { id: 1, email: 'a@b.c' } });
    await new IdentityClient({ baseUrl: 'http://id', fetch }).login('acme', 'a@b.c', 'pw');
    expect(calls[0]!.headers!['X-Client-IP']).toBeUndefined();
    expect(calls[0]!.headers!['X-Service-Token']).toBeUndefined();
  });
});

describe('per-service client shapes', () => {
  it('AiClient.runAgent posts to /api/agents/run', async () => {
    const { fetch, calls } = recorder({ id: 'a1', output: 'done', steps: 2 });
    const client = new AiClient({ baseUrl: 'http://ai', serviceToken: 's', fetch });
    const out = await client.runAgent({ goal: 'summarize' });
    expect(calls[0]!.url).toBe('http://ai/api/agents/run');
    expect(out.output).toBe('done');
  });

  it('AiClient.extract and DocumentReadingClient.readInvoice post to their own services', async () => {
    const { fetch, calls } = recorder({ data: { n: '1' }, provider: 'local', model: 'gemma4-e4b' });
    await new AiClient({ baseUrl: 'http://ai', serviceToken: 's', fetch }).extract({ instructions: 'Read n.', schema: { type: 'object' }, text: 'n=1', tier: 'small' });
    await new DocumentReadingClient({ baseUrl: 'http://reading', serviceToken: 's', fetch }).readInvoice({ text: 'Rechnungsnummer R-1' });
    expect(calls.map((c) => c.url)).toEqual(['http://ai/api/extract', 'http://reading/api/read/invoice']);
  });

  it('FilesClient.put base64-encodes bytes and PUTs to the object path', async () => {
    const { fetch, calls } = recorder({ bucket: 'b', key: 'k', size: 3 });
    const client = new FilesClient({ baseUrl: 'http://files', serviceToken: 's', fetch });
    await client.put('b', 'k', new Uint8Array([1, 2, 3]), { content_type: 'application/pdf' });
    expect(calls[0]!.method).toBe('PUT');
    expect(calls[0]!.url).toBe('http://files/api/objects/b/k');
    const body = JSON.parse(calls[0]!.body!);
    expect(body.content_base64).toBe(Buffer.from([1, 2, 3]).toString('base64'));
    expect(body.content_type).toBe('application/pdf');
  });

  it('FilesClient.put sends the retention day only when there is one', async () => {
    const { fetch, calls } = recorder({ bucket: 'b', key: 'k', retain_until: '2034-12-31' });
    const client = new FilesClient({ baseUrl: 'http://files', serviceToken: 's', fetch });
    expect((await client.put('b', 'k', 'AQID', { retain_until: '2034-12-31' })).retain_until).toBe('2034-12-31');
    expect(JSON.parse(calls[0]!.body!).retain_until).toBe('2034-12-31');
    await client.put('b', 'k', 'AQID');
    expect(JSON.parse(calls[1]!.body!)).not.toHaveProperty('retain_until');
  });

  it('AuditClient.list builds a query string from the filter', async () => {
    const { fetch, calls } = recorder({ events: [] });
    const client = new AuditClient({ baseUrl: 'http://audit', serviceToken: 's', fetch });
    await client.list({ actor: 'u1', limit: 10 });
    expect(calls[0]!.url).toBe('http://audit/api/events?actor=u1&limit=10');
  });

  it('IntegrationClient.proxy targets the connection proxy route', async () => {
    const { fetch, calls } = recorder({ status: 200, body: {} });
    const client = new IntegrationClient({ baseUrl: 'http://int', serviceToken: 's', fetch });
    await client.proxy(7, { path: '/v1/charges' });
    expect(calls[0]!.url).toBe('http://int/api/connections/7/proxy');
  });

  it('PaymentsClient.createIntent posts the intent; refund sends a partial amount', async () => {
    const { fetch, calls } = recorder({ id: 1, status: 'requires_payment' });
    const client = new PaymentsClient({ baseUrl: 'http://pay', serviceToken: 's', fetch });
    await client.createIntent({ reference: 'invoice:1', amount_minor: 500, confirm: true });
    expect(calls[0]!.url).toBe('http://pay/api/intents');
    expect(JSON.parse(calls[0]!.body!)).toMatchObject({ reference: 'invoice:1', amount_minor: 500, confirm: true });

    await client.refund(1, 200);
    expect(calls[1]!.url).toBe('http://pay/api/intents/1/refund');
    expect(JSON.parse(calls[1]!.body!)).toEqual({ amount_minor: 200 });
  });

  it('BankingClient.submitOrder base64-encodes the file and carries the idempotency key', async () => {
    const { fetch, calls } = recorder({ public_id: 'ord_1', status: 'accepted' });
    const client = new BankingClient({ baseUrl: 'http://bank', serviceToken: 's', fetch });
    const payload = Buffer.from('<Document/>', 'utf8');

    await client.submitOrder({
      connection: 'main',
      btf: { service_name: 'SCT', scope: 'AT', msg_name: 'pain.001' },
      payload,
      idempotencyKey: 'payment-run:M1',
    });
    expect(calls[0]!.url).toBe('http://bank/api/orders');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      connection: 'main',
      btf: { service_name: 'SCT', scope: 'AT', msg_name: 'pain.001' },
      payload_base64: payload.toString('base64'),
      idempotency_key: 'payment-run:M1',
    });

    // The dry run goes to the same route with ?validate=1 and no key: it
    // stores nothing, so there is nothing for a key to deduplicate.
    await client.previewOrder({ connection: 'main', btf: { service_name: 'SCT', msg_name: 'pain.001' }, payload });
    expect(calls[1]!.url).toBe('http://bank/api/orders?validate=1');
    expect(JSON.parse(calls[1]!.body!).idempotency_key).toBeUndefined();
  });

  it('BankingClient.submitOrder names the person who sent the file, and only when given', async () => {
    const { fetch, calls } = recorder({ public_id: 'ord_1', status: 'accepted' });
    const client = new BankingClient({ baseUrl: 'http://bank', serviceToken: 's', fetch });
    const payload = Buffer.from('<Document/>', 'utf8');
    await client.submitOrder({ connection: 'main', payload, idempotencyKey: 'payment-run:M1', actor: 'jane' });
    expect(JSON.parse(calls[0]!.body!).actor).toBe('jane');
    await client.submitOrder({ connection: 'main', payload });
    expect('actor' in JSON.parse(calls[1]!.body!)).toBe(false);
    // A dry run moves no money, so it names nobody.
    await client.previewOrder({ connection: 'main', payload, actor: 'jane' });
    expect(JSON.parse(calls[2]!.body!).actor).toBeUndefined();
  });

  it('BankingClient.listDownloads filters by connection and kind', async () => {
    const { fetch, calls } = recorder({ downloads: [] });
    const client = new BankingClient({ baseUrl: 'http://bank', serviceToken: 's', fetch });
    await client.listDownloads({ connection: 'main', kind: 'status' });
    expect(calls[0]!.url).toBe('http://bank/api/downloads?connection=main&kind=status');
    await client.listDownloads();
    expect(calls[1]!.url).toBe('http://bank/api/downloads');
  });

  it('every paged list method sends limit and offset, and omits them when unset', async () => {
    const { fetch, calls } = recorder({ total: 0, limit: 50, offset: 0 });
    const o = { baseUrl: 'http://x', serviceToken: 's', fetch };
    const page = { limit: 20, offset: 40 };
    await new AuditClient(o).list({ actor: 'u1', ...page });
    await new PaymentsClient(o).listIntents(page);
    await new PaymentsClient(o).ledger(page);
    await new IdentityClient(o).users(page);
    await new CustomersClient(o).list({ q: 'acme', ...page });
    await new NotificationClient(o).notifications('ada@acme.test', page);
    const bank = new BankingClient(o);
    await bank.listOrders({ connection: 'main', ...page });
    await bank.listDownloads({ kind: 'status', ...page });
    await bank.listStatements(page);
    await bank.findEntries({ credit: true, ...page });
    await new SearchClient(o).search({ collection: 'c', q: 'q', ...page });
    expect(calls.map((c) => c.url)).toEqual([
      'http://x/api/events?actor=u1&limit=20&offset=40',
      'http://x/api/intents?limit=20&offset=40',
      'http://x/api/ledger?limit=20&offset=40',
      'http://x/api/users?limit=20&offset=40',
      'http://x/api/parties?q=acme&limit=20&offset=40',
      'http://x/api/notifications?recipient=ada%40acme.test&limit=20&offset=40',
      'http://x/api/orders?connection=main&limit=20&offset=40',
      'http://x/api/downloads?kind=status&limit=20&offset=40',
      'http://x/api/statements?limit=20&offset=40',
      'http://x/api/entries?credit=1&limit=20&offset=40',
      'http://x/api/search?collection=c&q=q&limit=20&offset=40',
    ]);
    await new PaymentsClient(o).ledger();
    await bank.listOrders();
    await new IdentityClient(o).users();
    expect(calls.slice(-3).map((c) => c.url)).toEqual(['http://x/api/ledger', 'http://x/api/orders', 'http://x/api/users']);
  });

  it('SearchClient.search encodes facet filters as facet.<key> params', async () => {
    const { fetch, calls } = recorder({ total: 0, hits: [], facets: [] });
    const client = new SearchClient({ baseUrl: 'http://s', serviceToken: 's', fetch });
    await client.search({ collection: 'products', q: 'blue', filters: { color: 'blue' }, limit: 5 });
    expect(calls[0]!.url).toBe('http://s/api/search?collection=products&q=blue&facet.color=blue&limit=5');
  });

  it('NumberClient.next posts the scope to /api/next', async () => {
    const { fetch, calls } = recorder({ scope: 'invoice', value: 1, period_key: '2026', formatted: 'INV-2026-0001' });
    const client = new NumberClient({ baseUrl: 'http://n', serviceToken: 's', fetch });
    const out = await client.next('invoice');
    expect(calls[0]!.url).toBe('http://n/api/next');
    expect(JSON.parse(calls[0]!.body!)).toEqual({ scope: 'invoice' });
    expect(out.formatted).toBe('INV-2026-0001');
  });
});

describe('timeouts and retries', () => {
  /** A fetch that fails the first `failures` calls, then answers. */
  function flaky(failures: number, mode: 'throw' | 'status'): { fetch: FetchLike; count: () => number } {
    let calls = 0;
    const fetch: FetchLike = async () => {
      calls += 1;
      if (calls <= failures) {
        if (mode === 'throw') throw new Error('connect ECONNREFUSED');
        return { ok: false, status: 503, text: async () => '{"error":"unavailable"}' };
      }
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    };
    return { fetch, count: () => calls };
  }

  it('passes an abort signal so a stalled service cannot hang the caller', async () => {
    let seenSignal: AbortSignal | undefined;
    const fetch: FetchLike = async (_url, init) => {
      seenSignal = init?.signal;
      return { ok: true, status: 200, text: async () => '{}' };
    };
    await new NumberClient({ baseUrl: 'http://n', fetch }).get('invoice');
    expect(seenSignal).toBeInstanceOf(AbortSignal);
  });

  it('retries a GET that fails in transport', async () => {
    const { fetch, count } = flaky(1, 'throw');
    const client = new NumberClient({ baseUrl: 'http://n', fetch, retryDelayMs: 0 });
    await expect(client.get('invoice')).resolves.toBeTruthy();
    expect(count()).toBe(2);
  });

  it('retries a GET that gets a 503', async () => {
    const { fetch, count } = flaky(1, 'status');
    const client = new NumberClient({ baseUrl: 'http://n', fetch, retryDelayMs: 0 });
    await expect(client.get('invoice')).resolves.toBeTruthy();
    expect(count()).toBe(2);
  });

  it('gives up after the configured attempts and surfaces the failure', async () => {
    const { fetch, count } = flaky(99, 'throw');
    const client = new NumberClient({ baseUrl: 'http://n', fetch, retries: 2, retryDelayMs: 0 });
    await expect(client.get('invoice')).rejects.toThrow(/ECONNREFUSED/);
    expect(count()).toBe(3);
  });

  it('asks for no other route when an id is a dot segment', async () => {
    const { fetch, count } = flaky(0, 'throw');
    const client = new NumberClient({ baseUrl: 'http://n', fetch, retryDelayMs: 0 });
    for (const id of ['.', '..']) {
      await expect(client.get(id)).rejects.toMatchObject({ status: 404 });
    }
    expect(count()).toBe(0);
    // Only the whole segment is special; a slash in an id is escaped.
    await expect(client.get('..a')).resolves.toBeTruthy();
    await expect(client.get('../x')).resolves.toBeTruthy();
  });

  it('never replays a write — the client cannot know if it landed', async () => {
    const { fetch, count } = flaky(1, 'status');
    const client = new NumberClient({ baseUrl: 'http://n', fetch, retryDelayMs: 0 });
    await expect(client.next('invoice')).rejects.toBeInstanceOf(ServiceError);
    expect(count()).toBe(1);
  });
});
