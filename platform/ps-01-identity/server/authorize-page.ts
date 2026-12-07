import type { AuthorizeRequest } from './authorization.js';

/**
 * The one page PS-01 shows people: "Eine KI-App möchte zugreifen". Signing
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

function shell(title: string, body: string, data: unknown = {}): string {
  return `<!doctype html>
<html lang="de">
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

export function errorPage(message: string): string {
  return shell('Verbindung nicht möglich', `<h1>Verbindung nicht möglich</h1>\n<p>${escapeHtml(message)}</p>\n<p class="muted">Schließe dieses Fenster und versuche es in der App noch einmal. Hilft das nicht, gib der Administration Bescheid.</p>`);
}

function what(request: AuthorizeRequest): string {
  return `<p class="app"><strong>${escapeHtml(request.client_name)}</strong> <span class="muted">(${escapeHtml(request.client_host)})</span></p>
<p>möchte in deinem Namen auf die Firmensoftware zugreifen:</p>
<p class="mono">${escapeHtml(request.resource)}</p>`;
}

export function signInPage(request: AuthorizeRequest, orgHint: string | null): string {
  return shell(
    'Anmelden',
    `<h1>Anmelden, um eine KI-App zu verbinden</h1>
${what(request)}
<form id="signin" novalidate>
  <label>Organisation<input name="org_slug" autocomplete="organization" required value="${escapeHtml(orgHint ?? '')}"></label>
  <label>E-Mail<input name="email" type="email" autocomplete="username" required></label>
  <label>Passwort<input name="password" type="password" autocomplete="current-password" required></label>
  <label id="otp-field" hidden>Code aus der Authenticator-App<input name="otp" inputmode="numeric" autocomplete="one-time-code"></label>
  <p id="error" class="error" role="alert" hidden></p>
  <button type="submit">Anmelden</button>
</form>`,
    { step: 'signin' },
  );
}

export function consentPage(request: AuthorizeRequest, email: string, ticket: string): string {
  return shell(
    'KI-App verbinden',
    `<h1>KI-App verbinden?</h1>
${what(request)}
<ul>
  <li>Sie liest, was <strong>du</strong> in den freigegebenen Modulen sehen darfst — nicht mehr, und nur solange du diese Rechte hast.</li>
  <li>Sie ändert nichts: kein Senden, kein Buchen, kein Löschen.</li>
  <li>Was sie liest, geht an den Anbieter der App. Ob diese App erlaubt ist, entscheidet die Administration.</li>
  <li>Trennen kannst du jederzeit unter „Meine KI-Apps“ im Modul KI-Agenten.</li>
</ul>
<p class="muted">Angemeldet als ${escapeHtml(email)}. <button type="button" id="switch" class="linklike">Andere Person?</button></p>
<p id="error" class="error" role="alert" hidden></p>
<div class="actions">
  <button type="button" id="deny" class="secondary">Ablehnen</button>
  <button type="button" id="allow">Verbinden</button>
</div>`,
    { step: 'consent', ticket },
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

/** The page's behaviour, served from this origin so the CSP needs no inline script. */
export const PAGE_JS = `
(function () {
  var data = JSON.parse(document.getElementById('data').textContent || '{}');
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
        if (r.body && r.body.mfa_setup) return show('Richte zuerst die Zwei-Faktor-Anmeldung ein (in der Firmensoftware) und versuche es dann noch einmal.');
        if (details.some(function (d) { return d.field === 'otp'; })) {
          document.getElementById('otp-field').hidden = false;
          return show(f.get('otp') ? 'Der Code stimmt nicht.' : 'Bitte den Code aus der Authenticator-App eingeben.');
        }
        show(r.status === 429 ? 'Zu viele Versuche — bitte kurz warten.' : 'Organisation, E-Mail oder Passwort stimmen nicht.');
      }, function () { show('Keine Verbindung zum Server.'); });
    });
  }
  if (data.step === 'consent') {
    function decide(approve) {
      post('/oauth/authorize/decision', { ticket: data.ticket, approve: approve }).then(function (r) {
        if (r.body && r.body.redirect_to) return location.assign(r.body.redirect_to);
        show((r.body && r.body.error) || 'Das hat nicht geklappt — bitte in der App neu beginnen.');
      }, function () { show('Keine Verbindung zum Server.'); });
    }
    document.getElementById('allow').addEventListener('click', function () { decide(true); });
    document.getElementById('deny').addEventListener('click', function () { decide(false); });
    document.getElementById('switch').addEventListener('click', function () {
      post('/api/logout', {}).then(function () { location.reload(); });
    });
  }
})();
`;
