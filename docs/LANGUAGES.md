# Languages

Every module speaks English and German, and so does every service that writes
to people. A further language is two catalogues per module, one per service, and
no code.

## Who reads which language

| What | Language |
| --- | --- |
| The screens | the reader's: chosen in the menu or on the sign-in page, else the first of the browser's languages there is, else English |
| A module inside a shell (MOD-15, MOD-16) | the shell's: it opens the module with `?lang=` and asks for summaries and inboxes with it |
| Notifications, mails, documents | the company's: `DEFAULT_LANGUAGE` (`en` by default), because nobody can ask their reader. `deploy/provision.mjs --language de` sets it for the whole stack |
| A page a service shows in the browser (PS-01: connecting an AI app) | the browser's, else the company's |
| Texts a company writes itself (dunning letters, canned answers, agent instructions) | as written |
| History, audit events, change log, CSV headers, e-invoices, AI tools (MCP) | English or the standard's codes, whatever the setting: programs and later readers rely on one form |

What a service answers a module — errors, details of a refused request — is
English and shown as it came.

The language is no setting of the person's account: the modules without PS-01
have no place for it, and a browser keeps the choice.

## How it works

The English text in the code is the key.

```tsx
import { t, tn, tx, said } from './i18n';          // a screen (src/)

t('Save')
t('Page {n} of {total}', { n, total })              // never t(`Page ${n}`)
tn(rows.length, '{n} order', '{n} orders')          // a count
tx('Read {link} first.', { link: <a href="…">…</a> })
t('Open{#verb}')                                    // the note is for the translator only
said(error.message)                                 // what the server sent
fmtDate(row.due_date)                               // a day (src/when.ts)
verbatim('MOD-03')                                  // on purpose not a text
```

- **Screens** import `src/i18n.tsx`. `src/main.tsx` settles the language before
  it imports the app, so `t()` works in a table at the top of a file as well,
  and choosing another language reloads the page.
- **The server answers screens in English.** `said()` recognises the text by
  the pattern it was written with: `` `${what} not found` `` is the key
  `{what} not found`. So routes, tests and logs stay as they are. A text the
  tool cannot see at its place (built in a variable) is marked `msg('…')`.
  A day in such a sentence is shown the way the language writes it.
- **The change log** names a record and what was done to it by the route
  (`shared/route-words.ts`). `scripts/messages.mjs` takes the routes from
  `test/access-levels.txt` and asks for their words, as `Purchase order{#log}`.
- **The server writes itself** (documents, mails) with `t()`, `tn()` and `day()`
  from `server/language.ts`, in the company's language. Notifications are
  written in English where they arise and translated when they leave
  (`server/people.ts`).

- **A platform service that writes to people itself** carries a small copy of
  the same: `shared/i18n.ts` (MOD-03's), `shared/locales/index.ts`,
  `server/language.ts` and `test/i18n.test.ts` are one file in all of them
  (`deploy/test/service-copies.test.ts`), `shared/locales/de.ts` is its own.
  These are PS-01 (the page that connects an AI app, security notices), PS-03
  (briefing, wrap-up, alerts of the stack), PS-05 (names of connector actions),
  PS-12 (the INI and HIA letters), PS-13 (what an agent's person is asked) and
  PS-15 (warnings beside a read invoice); the registry marks them
  `writesToPeople`. What is stored, hashed or handed to a program stays English
  and is translated where a person sees it. The alerts `deploy/provision.mjs`
  writes are English too; PS-03 knows them all (`server/ops-texts.ts`, held by
  `deploy/test/company-language.test.ts`).

The catalogues are in `shared/locales/`: `de.common.ts` for the shared files
and what three or more modules say (the same file everywhere, a guarded
copy-in: change it in MOD-03, then `node scripts/new-module.mjs --sync`), and
`de.ts` for the module's own. `messages` are texts of screens and documents,
`server` are patterns of what the server sends. A screen loads only the
language it shows.

## What stays English

What a person typed stays as typed, and so does what is stored: history rows,
the example data of a first start, a default title until it is shown. The names
of the fields in the change log are the ones the program sends. The
descriptions of the MCP tools are for the model; their titles are translated.

## Adding or changing a text

Write it in English inside `t()`, then, in the module:

```sh
npm run messages              # what is missing, unused, or written past t()
npm run messages -- --write   # enters the keys, empty; the words are yours
```

`test/i18n.test.ts` fails while something is missing, unused, has other
`{holes}` than the English, or is a visible text outside `t()`.
`deploy/test/languages.test.ts` holds the modules together: nothing unused in
the shared catalogue, and one English text translated the same way everywhere
(two meanings are told apart with a note, `Open{#verb}`), and no translated text
where a value is sent or compared: `<option value={t('daily')}>` works in English only.

## Adding a language

```sh
node scripts/new-language.mjs fr --name Français --date DD/MM/YYYY
```

enters it in every `shared/locales/index.ts` and in `modules/registry.json` (what
`deploy/provision.mjs --language` accepts), and writes the catalogues with every
key, empty, with the plural forms that language has. Then translate:
`fr.common.ts` once (in MOD-03, then `--sync`), `fr.ts` in each module, in each
service that writes to people and in `scripts/module-template/` (what a new
module starts with). Until a
suite is green its module mixes French with English, so ship a language when all
are. Afterwards look at it: `node deploy/mobile-check.mjs --lang fr` measures
every screen on a phone and a desktop with the longer words.

What a language needs beyond that: letters the PDF font lacks (the documents'
base fonts cover Western Europe — `server/pdf.ts`), and numbers: amounts are
written and read as in Austria and Germany (`1.234,56 €`) in every language.

## German: the words we use

| English | German |
| --- | --- |
| product, article, SKU | Artikel, Artikelnummer |
| purchase order | Bestellung |
| order (a customer's) | Auftrag; in the shop: Bestellung |
| offer | Angebot |
| invoice / supplier bill | Rechnung / Eingangsrechnung |
| credit note / cancellation | Gutschrift / Storno |
| dunning | Mahnung |
| stock, movement, warehouse | Bestand, Lagerbewegung, Lager |
| customer, supplier, contact | Kunde, Lieferant, Ansprechpartner |
| employee, leave, time tracking, timesheet, timer | Mitarbeiter, Urlaub, Zeiterfassung, Stundenzettel, Stoppuhr |
| expense claim, per diem | Reisekostenabrechnung, Tagesgeld |
| matter, retention class, legal hold (MOD-09) | Akte, Dokumentenart, Löschsperre |
| ticket, agent (support) | Ticket, Bearbeiter |
| AI agent | KI-Agent |
| draft, open, overdue, paid | Entwurf, offen, überfällig, bezahlt |
| dashboard, widget, board | Übersicht, Kachel, Tafel |
| settings, sign in, sign out | Einstellungen, anmelden, abmelden |
| view / edit / manage (levels) | Ansehen / Bearbeiten / Verwalten |

The reader is addressed as "Sie". Buttons say the action in the infinitive
("Speichern", "Rechnung stornieren"); a refusal says what to do. Avoid a form
that names only men where another reads as well ("Ansprechpartner", "Kunde"
as in the law are kept).
