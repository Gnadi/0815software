import { describe, expect, it } from 'vitest';
import type { GatewayAction } from '@0815software/platform-clients';
import { createExternal, type GatewayApi } from '../server/external.js';

/**
 * The run waiting for its person through PS-05's long-poll: a dropped poll is
 * tried again rather than ending a half-done sign-in; a gateway that stays
 * away ends the wait with its error.
 */

const ACTION = {
  connector_id: 4, connector: 'Browser', kind: 'browser', template: null, version: 1, action: 'browser.open', name: 'open',
  title: 'Öffnen', description: 'Open a page', input_schema: { type: 'object' }, access: 'read', personal_data: true, auth_mode: 'none', ready: true,
} as unknown as GatewayAction;
const RUN = { person: 'eva@acme.test', executionId: 1, runId: 9, companyData: false, agentId: 3 };

function api(fails: number): GatewayApi & { polls: number } {
  let left = fails;
  const out = {
    polls: 0,
    async gatewayCatalogue() {
      return { actions: [ACTION] };
    },
    async callAction() {
      return { result: { status: 'waiting', wait: 1, reason: 'login', text: 'Sign-in', session: 5 }, text: '', bytes: 0, version: 1, cost_microcents: 0 };
    },
    async browserWait() {
      out.polls++;
      if (left-- > 0) throw new Error('socket hang up');
      return { result: { status: 'done' as const, text: 'Signed in' } };
    },
  };
  return out as unknown as GatewayApi & { polls: number };
}

describe('waiting on the person', () => {
  it('survives a dropped poll', async () => {
    const gateway = api(2);
    const host = createExternal(gateway);
    await host.tools(RUN, ['browser.open']);
    expect(await host.call(RUN, 'browser.open', { url: 'https://x.example/' })).toEqual({ output: 'Signed in' });
    expect(gateway.polls).toBe(3);
  });

  it('gives up when the gateway stays away', async () => {
    const host = createExternal(api(10));
    await host.tools(RUN, ['browser.open']);
    await expect(host.call(RUN, 'browser.open', { url: 'https://x.example/' })).rejects.toThrow(/socket hang up/);
  });
});
