import { BaseClient } from './http.js';
import type { BrowserInput, BrowserLoginSites, BrowserSessionState, BrowserSessionView } from './types.js';

const enc = encodeURIComponent;

/**
 * Client for PS-13 Browser (default port 4013), the live view's side (token
 * granted `watch`): the run's person watches, takes over, says yes. Every
 * call names that person — PS-13 answers 404 for anyone else's session.
 * The agent's side goes through PS-05's browser connector, not this client.
 */
export class BrowserClient extends BaseClient {
  sessions(person: string): Promise<{ sessions: { id: number; ref: string; state: BrowserSessionState; created_at: string }[] }> {
    return this.apiGet(`/api/people/sessions?person=${enc(person)}`);
  }

  view(id: number, person: string): Promise<{ session: BrowserSessionView }> {
    return this.apiGet(`/api/sessions/${enc(id)}/view?person=${enc(person)}`);
  }

  /** The live picture, base64 JPEG; null until there is one. */
  frame(id: number, person: string): Promise<{ frame: string | null; type: string }> {
    return this.apiGet(`/api/sessions/${enc(id)}/frame?person=${enc(person)}`);
  }

  /** Take over — to sign in only on the login list, or a site confirmed with `confirm_site` where the approval allows it. */
  takeOver(id: number, person: string, confirmSite = false): Promise<{ session: BrowserSessionView }> {
    return this.apiPost(`/api/sessions/${enc(id)}/takeover`, { person, confirm_site: confirmSite });
  }

  input(id: number, person: string, event: BrowserInput): Promise<void> {
    return this.apiPost(`/api/sessions/${enc(id)}/input`, { person, event });
  }

  /** The admin's view (scope `login-sites`): sign-in websites people confirmed for themselves, and the blocked ones. */
  loginSites(): Promise<BrowserLoginSites> {
    return this.apiGet('/api/login-sites');
  }

  /** Block a sign-in website: its confirmations go, and nobody can confirm it again. */
  blockLoginSite(host: string, actor: string): Promise<BrowserLoginSites> {
    return this.apiPost('/api/login-sites/block', { host, actor });
  }

  unblockLoginSite(host: string): Promise<BrowserLoginSites> {
    return this.apiPost('/api/login-sites/unblock', { host });
  }

  /** `remember`: keep this sign-in for later runs of the same agent (at most 30 days; the cookies, never the password). */
  giveBack(id: number, person: string, remember = false): Promise<{ session: BrowserSessionView }> {
    return this.apiPost(`/api/sessions/${enc(id)}/give-back`, { person, remember });
  }

  /** Yes or no to a send, download or payment the agent asked for. */
  confirm(id: number, person: string, approve: boolean): Promise<{ session: BrowserSessionView }> {
    return this.apiPost(`/api/sessions/${enc(id)}/confirm`, { person, approve });
  }

  pause(id: number, person: string): Promise<{ session: BrowserSessionView }> {
    return this.apiPost(`/api/sessions/${enc(id)}/pause`, { person });
  }

  resume(id: number, person: string): Promise<{ session: BrowserSessionView }> {
    return this.apiPost(`/api/sessions/${enc(id)}/resume`, { person });
  }

  stop(id: number, person: string): Promise<{ ok: true }> {
    return this.apiPost(`/api/sessions/${enc(id)}/stop`, { person });
  }
}
