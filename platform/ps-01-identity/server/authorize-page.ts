import type { Translator } from '../shared/i18n.js';
import type { AuthorizeRequest } from './authorization.js';

/**
 * The one page PS-01 shows people: an AI app asks for access. It is in the
 * language of their browser (server/language.ts, `readerOf`). Signing
 * in goes through `POST /api/login` from this page — the same throttle,
 * second factor and audit as everywhere else, no second sign-in to harden.
 *
 * Its own CSP: scripts and styles from this origin only (no inline code),
 * nothing may frame it (clickjacking a consent button is the classic attack
 * on this page), and nothing may be posted anywhere: the decision goes back
 * by fetch and the browser is sent on from the answer.
 */

export const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** JSON for a data block: `<` escaped, so no value can close the script element. */
const dataBlock = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');

function shell({ language }: Translator, title: string, body: string, data: unknown = {}): string {
  return `<!doctype html>
<html lang="${escapeHtml(language)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/oauth/authorize.css">
</head>
<body>
<main class="card">
${body}
</main>
<script type="application/json" id="data">${dataBlock(data)}</script>
<script src="/oauth/authorize.js"></script>
</body>
</html>`;
}

/** A text with markup around its holes: the text is escaped, `html` is not. */
function rich(text: string, html: Record<string, string>): string {
  return escapeHtml(text).replace(/\{(\w+)\}/g, (hole, name: string) => html[name] ?? hole);
}

export function errorPage(reader: Translator, message: string): string {
  const { t, said } = reader;
  const title = t('The connection is not possible');
  return shell(reader, title, `<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(said(message))}</p>
<p class="muted">${escapeHtml(t('Close this window and try again in the app. If that does not help, tell your administrator.'))}</p>`);
}

function what({ t }: Translator, request: AuthorizeRequest): string {
  return `<p class="app"><strong>${escapeHtml(request.client_name)}</strong> <span class="muted">(${escapeHtml(request.client_host)})</span></p>
<p>${escapeHtml(t('wants to use the company’s software on your behalf:'))}</p>
<p class="mono">${escapeHtml(request.resource)}</p>`;
}

export function signInPage(reader: Translator, request: AuthorizeRequest, orgHint: string | null): string {
  const { t } = reader;
  return shell(
    reader,
    t('Sign in'),
    `<h1>${escapeHtml(t('Sign in to connect an AI app'))}</h1>
${what(reader, request)}
<form id="signin" novalidate>
  <label>${escapeHtml(t('Organization'))}<input name="org_slug" autocomplete="organization" required value="${escapeHtml(orgHint ?? '')}"></label>
  <label>${escapeHtml(t('Email'))}<input name="email" type="email" autocomplete="username" required></label>
  <label>${escapeHtml(t('Password'))}<input name="password" type="password" autocomplete="current-password" required></label>
  <label id="otp-field" hidden>${escapeHtml(t('Code from your authenticator app'))}<input name="otp" inputmode="numeric" autocomplete="one-time-code"></label>
  <p id="error" class="error" role="alert" hidden></p>
  <button type="submit">${escapeHtml(t('Sign in'))}</button>
</form>`,
    {
      step: 'signin',
      say: {
        mfa: t('Set up two-factor sign-in first, in the company’s software, then try again.'),
        code: t('Please enter the code from your authenticator app.'),
        wrongCode: t('That code is not right.'),
        wait: t('Too many attempts. Please wait a moment.'),
        wrong: t('The organization, email or password is not right.'),
        offline: t('No connection to the server.'),
      },
    },
  );
}

export function consentPage(reader: Translator, request: AuthorizeRequest, email: string, ticket: string): string {
  const { t } = reader;
  return shell(
    reader,
    t('Connect an AI app'),
    `<h1>${escapeHtml(t('Connect this AI app?'))}</h1>
${what(reader, request)}
<ul>
  <li>${rich(t('It reads what {you} may see in the modules that were released for it, no more, and only while you have these rights.'), { you: `<strong>${escapeHtml(t('you'))}</strong>` })}</li>
  <li>${escapeHtml(t('It changes nothing: it cannot send, post or delete.'))}</li>
  <li>${escapeHtml(t('What it reads goes to the app’s provider. Your administrator decides whether this app is allowed.'))}</li>
  <li>${escapeHtml(t('You can disconnect it at any time under “My AI apps” in the AI Agents module.'))}</li>
</ul>
<p class="muted">${escapeHtml(t('Signed in as {email}.', { email }))} <button type="button" id="switch" class="linklike">${escapeHtml(t('Someone else?'))}</button></p>
<p id="error" class="error" role="alert" hidden></p>
<div class="actions">
  <button type="button" id="deny" class="secondary">${escapeHtml(t('Decline'))}</button>
  <button type="button" id="allow">${escapeHtml(t('Connect'))}</button>
</div>`,
    { step: 'consent', ticket, say: { failed: t('That did not work. Please start again in the app.'), offline: t('No connection to the server.') } },
  );
}

export const PAGE_CSS = `
:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
.card { max-width: 30rem; margin: 1.5rem; padding: 1.75rem; border: 1px solid color-mix(in srgb, CanvasText 18%, transparent); border-radius: 10px; }
h1 { font-size: 1.3rem; margin: 0 0 1rem; }
.app { font-size: 1.1rem; margin: 0 0 .25rem; }
.muted { opacity: .7; }
.mono { font-family: ui-monospace, monospace; font-size: .9rem; word-break: break-all; }
ul { padding-left: 1.2rem; line-height: 1.45; }
label { display: grid; gap: .3rem; margin: 0 0 .9rem; font-size: .9rem; }
input { font: inherit; padding: .55rem .6rem; border-radius: 6px; border: 1px solid color-mix(in srgb, CanvasText 30%, transparent); }
button { font: inherit; padding: .6rem 1.1rem; border-radius: 6px; border: 0; background: #1f5fbf; color: #fff; cursor: pointer; }
button.secondary { background: transparent; color: inherit; border: 1px solid color-mix(in srgb, CanvasText 30%, transparent); }
button.linklike { background: none; color: inherit; padding: 0; text-decoration: underline; }
.actions { display: flex; gap: .75rem; justify-content: flex-end; margin-top: 1.25rem; }
.error { color: #b3261e; }
`;

/** The page's behaviour, served from this origin so the CSP needs no inline script. Its texts come with the page (`say`). */
export const PAGE_JS = `
(function () {
  var data = JSON.parse(document.getElementById('data').textContent || '{}');
  var say = data.say || {};
  var error = document.getElementById('error');
  function show(message) { if (error) { error.textContent = message; error.hidden = false; } }
  function post(url, body) {
    return fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (b) { return { status: r.status, body: b }; }); });
  }
  if (data.step === 'signin') {
    var form = document.getElementById('signin');
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var f = new FormData(form);
      var body = { org_slug: f.get('org_slug'), email: f.get('email'), password: f.get('password') };
      if (f.get('otp')) body.otp = f.get('otp');
      post('/api/login', body).then(function (r) {
        if (r.status === 200) return location.reload();
        var details = (r.body && r.body.details) || [];
        if (r.body && r.body.mfa_setup) return show(say.mfa);
        if (details.some(function (d) { return d.field === 'otp'; })) {
          document.getElementById('otp-field').hidden = false;
          return show(f.get('otp') ? say.wrongCode : say.code);
        }
        show(r.status === 429 ? say.wait : say.wrong);
      }, function () { show(say.offline); });
    });
  }
  if (data.step === 'consent') {
    function decide(approve) {
      post('/oauth/authorize/decision', { ticket: data.ticket, approve: approve }).then(function (r) {
        if (r.body && r.body.redirect_to) return location.assign(r.body.redirect_to);
        show((r.body && r.body.error) || say.failed);
      }, function () { show(say.offline); });
    }
    document.getElementById('allow').addEventListener('click', function () { decide(true); });
    document.getElementById('deny').addEventListener('click', function () { decide(false); });
    document.getElementById('switch').addEventListener('click', function () {
      post('/api/logout', {}).then(function () { location.reload(); });
    });
  }
})();
`;
