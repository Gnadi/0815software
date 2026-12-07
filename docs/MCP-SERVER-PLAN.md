# 0815software als MCP-Server — Recherche und Plan

Status: **Phase M1 umgesetzt** (MOD-03, 04, 10, 11, 12, 13; Vertrag in
[`MCP-CONTRACT.md`](./MCP-CONTRACT.md)); von **M2** stehen die eine Adresse
in MOD-18 (`/mcp/stack` mit `whats_waiting`, `search`, `customer_overview`,
„Meine KI-Apps“, erlaubte KI-Apps) und OAuth 2.1 in PS-01 (PKCE, CIMD,
Zustimmung, Audience) und die Lesewerkzeuge der übrigen Module mit Ebenen
(MOD-05, 06, 08, 14, 17 — je ein Abschnitt „MCP tools“ im README; MOD-18
reicht sie als Aktionen weiter). Offen: MOD-09 (eigene Anmeldung, ohne
Ebenen — Endpunkt mit eigenem Schlüssel in M3) und M3–M4 — **Fassung 2.** Stand 07.12.2026. Gehört zu
[`AI-AGENTS-PLAN.md`](./AI-AGENTS-PLAN.md) (dort Phase A). Seit Fassung 2:
die **eine Adresse für den ganzen Stack stellt MOD-18 „KI-Agenten“
bereit**, nicht MOD-15; eingeschaltet wird **in der Oberfläche**.
Entscheidungen in Abschnitt 13.

## 1. Worum es geht

Die KI-Assistenten, die Kunden schon haben — **Microsoft 365 Copilot**
(über Copilot Studio), **Claude**, **ChatGPT** — sollen auf die 0815-Module
zugreifen können: „Welche Rechnungen von Müller sind überfällig?“, „Trag mir
zwei Stunden auf Projekt Umbau ein“, „Entwirf ein Angebot wie das letzte für
Huber“. Dafür bietet 0815software einen **MCP-Server** an — die andere
Richtung zu den Konnektoren in MOD-18.

Warum das strategisch passt:

- **Ein Weg statt vieler Adapter.** Statt dass wir BMD, SAP & Co. anbinden,
  binden die Assistenten *uns* an. Der Kunde arbeitet in Copilot in Teams
  oder Outlook und erreicht dort seine 0815-Daten.
- **MOD-18 nutzt denselben Server.** Die eingebauten 0815-Konnektoren der
  KI-Agenten sind genau diese Werkzeuge — eine Definition, zwei Nutzer.
- **Wer Bildschirmsteuerung will**, macht das mit dem Assistenten auf dem
  eigenen Rechner; für 0815 braucht der dann keine Oberfläche, sondern
  nimmt den MCP-Server.

## 2. Recherche

### Wie man gute MCP-Server baut

- **Werkzeuge für Agenten, nicht für Programmierer.** Anthropic empfiehlt,
  nicht jede API-Route als Werkzeug abzubilden, sondern **wenige,
  aufgabenbezogene** Werkzeuge mit klaren Namen und Namensräumen, knappen
  Antworten und hilfreichen Fehlermeldungen
  ([Anthropic: Writing tools for agents](https://www.anthropic.com/engineering/writing-tools-for-agents)).
- **Weniger Werkzeuge, bessere Agenten.** Mit wachsender Werkzeugzahl wird
  die Auswahl unzuverlässiger (IBM, MCP Dev Summit); der Business-Central-
  Katalog solle „wie Regalfläche“ behandelt werden, jedes Werkzeug müsse
  seinen Platz rechtfertigen
  ([demiliani, 11/2026](https://demiliani.com/2026/11/16/fewer-tools-better-agents-curating-the-dynamics-365-business-central-mcp-catalog/),
  [IBM watsonx Orchestrate](https://developer.watson-orchestrate.ibm.com/agents/agent_design/mcp_integration)).
  Eine feste Obergrenze ist nicht belegt.
- **Werkzeug-Hinweise und strukturierte Antworten**: `readOnlyHint`,
  `destructiveHint`, `idempotentHint` (für Clients nur Hinweise, nicht
  vertrauenswürdig), `outputSchema` mit `structuredContent` plus Text für
  ältere Clients ([Tool annotations](https://modelcontextprotocol.io/community/interest-groups/tool-annotations.md)).

### Wie es ein ERP-Hersteller macht: Business Central

Microsofts offizieller MCP-Server ist das nächste Vorbild
([Configure MCP server](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/ai/configure-mcp-server),
[MCP overview](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/ai/mcp-overview)):

- **Standard nur lesend.** Anlegen, Ändern, Löschen muss der Admin je
  Objekt ausdrücklich erlauben; jede erlaubte Operation wird ein eigenes
  Werkzeug.
- **Die Rechte der Person gelten trotzdem**: „anlegen“ geht nur, wenn sie
  im System anlegen darf.
- Ein-Klick „alle Standard-APIs als Werkzeuge“ gibt es — und genau davor
  warnt die Praxis (siehe oben).
- Xero, HubSpot und andere bieten ebenfalls überwiegend Lese- und wenige
  Anlege-Werkzeuge an ([Xero MCP Server](https://mcpservers.org/servers/XeroAPI/xero-mcp-server)).

### Was die Assistenten zum Anbinden brauchen

| Assistent | Anmeldung am MCP-Server | Quelle |
| --- | --- | --- |
| **Claude** (Custom Connector) | OAuth (eigene Client-ID per CIMD, dynamische Registrierung oder fest registriert), API-Schlüssel, oder keine. OAuth beschränkt auf das, was die Person sehen darf; ein geteilter Schlüssel nicht. | [Claude Help](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) |
| **Copilot Studio** (→ M365 Copilot in Teams/Outlook) | keine, API-Schlüssel oder OAuth 2.0; laut einer Herstellerdoku kein API-Schlüssel für MCP in deklarativen Agenten | [developerscantina](https://www.developerscantina.com/p/mcp-copilot-studio-api-key/), [Fiscal.ai](https://docs.fiscal.ai/docs/guides/mcp-integration) |
| **ChatGPT** (Apps / Entwicklermodus, bezahlte Pläne) | OAuth | [Fieldproxy-Leitfaden](https://www.fieldproxy.ai/guides/how-to-use-mcp-with-chatgpt-claude-copilot) |

Folgerung: **OAuth ist Pflicht** für alle drei; ein persönlicher
Zugangsschlüssel reicht für Claude und Copilot Studio als schneller erster
Schritt.

### Protokoll und Sicherheit

- Aktuelle Spezifikation **2026-07-28**, Transport Streamable HTTP;
  MCP-Server sind OAuth-Resource-Server mit **Protected Resource Metadata
  (RFC 9728)**; Clients identifizieren sich per **Client ID Metadata
  Document**, Dynamic Client Registration ist abgekündigt
  ([WorkOS](https://workos.com/blog/mcp-2026-spec-agent-authentication),
  [Stacktree](https://stacktr.ee/blog/mcp-2026-spec-changes)).
- Sicherheitsregeln der Spezifikation
  ([Security Best Practices](https://modelcontextprotocol.io/specification/2026-07-28/basic/security_best_practices.md)):
  **keine Token-Weitergabe** — der Server nimmt nur Tokens an, die *für ihn*
  ausgestellt wurden (Audience prüfen), und reicht sie nie weiter;
  Confused-Deputy-Schutz bei der Zustimmung; Sitzungen und Cookies
  gehärtet.
- **MCP Apps** (offizielle Erweiterung seit 26.01.2026): ein Werkzeug kann
  eine kleine Oberfläche mitliefern (`ui://`), die Claude, ChatGPT und
  VS Code im Gespräch anzeigen; ohne Unterstützung fällt es auf Text zurück
  ([MCP Blog](https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/),
  [Thoughtworks Radar](https://www.thoughtworks.com/radar/platforms/mcp-apps)).
- Die öffentliche **MCP Registry** nimmt keine privaten Server; ein
  0815-Server ist je Kunde eine eigene Adresse — dort also nicht
  einzutragen ([Registry About](https://modelcontextprotocol.io/registry/about.md)).

Die meisten Quellen zu Client-Details sind Drittanbieter-Leitfäden; vor der
Umsetzung jeweils gegen die Herstellerdoku prüfen.

## 3. Grundsätze

1. **Aus, bis jemand ihn einschaltet.** Ohne Konfiguration ändert sich an
   keinem Modul ein Byte (wie beim Shell-Contract). Eingeschaltet wird je
   Installation, von `manage`.
2. **Kein zweiter Weg an den Regeln vorbei.** Jedes Werkzeug läuft über eine
   **bestehende Route** des Moduls, durch dieselbe `server/auth.ts` und
   dieselbe `server/access.ts`. Ein Werkzeug kann nie mehr als die Person
   in der Oberfläche.
3. **Wenige, aufgabenbezogene Werkzeuge.** Nicht jede Route wird ein
   Werkzeug. Eine Person sieht nur Werkzeuge der Module, auf die sie eine
   Stufe hat, und Schreibwerkzeuge nur mit `edit`.
4. **Lesen standardmäßig, Schreiben nur als Entwurf** — wie Business
   Central: Schreibwerkzeuge schaltet der Admin einzeln ein. Und selbst dann
   legen sie nur **Entwürfe** oder **eigene, rücknehmbare Einträge** an.
   Nie: Rechnung ausstellen, etwas an Kunden senden, zahlen, löschen,
   Rechte oder Einstellungen ändern.
5. **Jede Änderung nennt die Person** (CLAUDE.md Regel 4) und dazu die
   KI-App, über die sie kam: `actorOf` + „über Claude“ in Historie und PS-07.
6. **Daten aus Kundenhand sind markiert.** Ticketnachrichten, Mails,
   Dokumenttexte stammen oft von Dritten und können Anweisungen enthalten.
   Solche Felder tragen `"source": "external"`; deshalb auch Grundsatz 4.
7. **Kein Token wird weitergereicht.** Der MCP-Endpunkt nimmt nur Tokens
   für sich an und ruft Module mit eigenen, kurzlebigen Sitzungen der
   Person auf (wie die Handoffs von MOD-15).
8. **Die Module formatieren ihre Werte selbst** (Shell-Contract Regel 1):
   Geld kommt als Cent *und* als Anzeigetext des Moduls.

## 4. Aufbau

```
Claude · ChatGPT · Copilot Studio · MOD-18
        │ ein Endpunkt pro Stack, OAuth über PS-01
        ▼
MOD-18 KI-Agenten /mcp   — sammelt die Werkzeuge der Module, filtert nach Stufe,
        │                  übergreifende Werkzeuge (was wartet, Suche, Kunde)
        │ Sitzung der Person je Modul (Handoff, wie MOD-15s Cross-Module-Actions)
        ▼
jedes Modul  /mcp        — Copy-in server/mcp.ts + eigene server/mcp-tools.ts
        │                  jedes Werkzeug = eine bestehende Route
        ▼
server/auth.ts → server/access.ts → Route
```

- **Jedes Modul hat einen eigenen Endpunkt `/mcp`** (CLAUDE.md Regel 1: es
  läuft auch allein). `server/mcp.ts` ist ein **Copy-in** (Protokoll,
  Anmeldung, Auflisten, Aufrufen, Fehlerform) und kommt in `GUARDED` von
  `scripts/new-module.mjs`; was das Modul anbietet, steht in einer eigenen
  `server/mcp-tools.ts` — wie `access.ts` neben `auth.ts`.
- **Ein Stack bekommt eine Adresse — in MOD-18.** Zehn Konnektoren mit
  zehn Anmeldungen wären für Kunden unbrauchbar. Die Sammelstelle sitzt im
  Modul „KI-Agenten“, weil dort ohnehin alles KI-bezogene liegt (Agenten,
  Berichte, Freigaben, „Meine KI-Apps“). Läge sie in MOD-15, wäre MOD-15
  Pflicht für jeden, der KI nutzen will — obwohl es eine Oberfläche für
  Dashboards ist. So gilt: **wer eine Adresse für alles will, installiert
  das KI-Modul; wer nur ein Modul hat, verbindet dessen eigenen Endpunkt.**
  MOD-18 übernimmt dafür das Muster von MOD-15: Liste der Module im Stack
  (`peers` in der Registry), Rechte der Person aus PS-01, Handoff-Sitzung
  je Modul. Werkzeuge bekommen ein Präfix je Modul (`billing_…`,
  `support_…`).
- Ein Werkzeug in `mcp-tools.ts` beschreibt: Name, Titel (deutsch, für die
  Anzeige), Beschreibung (englisch, für das Modell), Eingabe- und
  Ausgabeschema, die Route (`'GET /api/invoices'`), wie Argumente auf die
  Route abgebildet werden, und wie die Antwort gekürzt wird. Die
  Zugriffsstufe wird **nicht** angegeben, sondern aus `access.ts`
  abgeleitet; `readOnlyHint` ebenso.
- MOD-01 (Kundenportal), MOD-07 (Shop) und MOD-09 (Dokumente) melden eigene
  Benutzer an; über die Shell sind sie nicht erreichbar (wie heute beim
  Einbetten). MOD-09 bekommt einen eigenen Endpunkt mit eigenem Schlüssel
  (Phase M3).

## 5. Was wir anbieten

Leitfrage je Werkzeug: *Würde eine Person das einen Kollegen fragen?*
Ziel: rund **40 Werkzeuge im ganzen Stack**, eine Person sieht typischerweise
15–25. ✎ = Schreibwerkzeug, vom Admin einzeln einzuschalten, braucht `edit`.

### Übergreifend (MOD-18)

| Werkzeug | Was | Grundlage |
| --- | --- | --- |
| `whats_waiting` | „Was wartet auf mich?“ — über alle Module | `GET /api/inbox` jedes Moduls (NOTIFICATIONS-PLAN) + Summaries |
| `search` | ein Suchbegriff über alle Module, Treffer mit Typ und Link | PS-09, sonst die Listen-Routen der Module mit `q` |
| `customer_overview` | alles zu einem Kunden: offene Angebote, Aufträge, Rechnungen, Tickets, Zeiten, Deals | PS-11-Kunde + Kundenkontext der Shell |

### Je Modul

Die Liste ist von der Fachseite so bestätigt. **Jedes Werkzeug wird
dokumentiert**: im README des Moduls ein Abschnitt „MCP-Werkzeuge“ (Name,
was es tut, welche Route, welche Stufe, lesen oder Entwurf), dazu die
Gesamtliste in `docs/MCP-CONTRACT.md` und in der Oberfläche von MOD-18
unter Einstellungen — mit Schalter je Schreibwerkzeug. Ein Test vergleicht
README-Abschnitt und `mcp-tools.ts`, damit beides nicht auseinanderläuft
(wie die Registry-Drift-Suite).

| Modul | Lesen | ✎ Schreiben (nur Entwurf / eigener Eintrag) | Bewusst nicht |
| --- | --- | --- | --- |
| **MOD-04** Rechnungen | `billing_find_invoices` (`GET /api/invoices`: Kunde, Status, Zeitraum), `billing_get_invoice`, `billing_overdue` (`GET /api/dunning`), `billing_customer_ledger` | `billing_draft_invoice` (`POST /api/invoices`, Entwurf), `billing_draft_invoice_from_offer` (`POST /api/invoices/import-offer`) | ausstellen (`finalize`), stornieren, Gutschrift, Mahnung, Zahlung, Zahlungsläufe/SEPA, Exporte, löschen |
| **MOD-13** Angebote | `offers_find`, `offers_get` | `offers_draft` (`POST /api/offers`), `offers_revise` (aus einem gesendeten Angebot eine neue Fassung als Entwurf, `POST /api/offers/:id/revise`) | senden, annehmen, ablehnen, zurückziehen |
| **MOD-10** CRM | `crm_find` (Firmen, Kontakte, Deals), `crm_get_deal`, `crm_followups_due` | `crm_log_activity` (`POST /api/activities`), `crm_create_deal` | Deal-Inhaber ändern, löschen |
| **MOD-12** Support | `support_find_tickets`, `support_get_ticket` (Verlauf, externe Nachrichten markiert) | `support_add_internal_note` (nur interner Kommentar) | Antwort an Kunden, Status/Priorität/Zuweisung (Phase 2 prüfen) |
| **MOD-11** Zeit & Abwesenheit | `time_my_week`, `time_find_projects`, `leave_my_balance`, `leave_team_calendar` | `time_book_entry` (`POST /api/entries`, eigene Zeit), `time_timer_start` / `_stop`, `leave_request` (`POST /api/leave/requests` — läuft in die normale Genehmigung) | Woche abgeben, genehmigen, Spesen |
| **MOD-03** Lager | `stock_check` (Artikel → Bestand je Lager), `stock_low` (unter Mindestbestand), `stock_movements` | — | Buchungen, Umlagerungen |
| **MOD-06** Beschaffung | `purchasing_find`, `purchasing_get` (Status, Freigaben, Wareneingang) ✓ | `purchasing_draft_request` (`POST /api/pos`, Entwurf) | einreichen, freigeben, bestellen |
| **MOD-17** Aufträge | `orders_find`, `orders_get` (Lieferstatus, Lieferscheine, Reservierung) ✓ | — | anlegen, liefern, stornieren, an Rechnung übergeben |
| **MOD-05** Mitarbeiter | `people_find` (Name, Rolle, Abteilung, Dienstkontakt), `people_get` (Vorgesetztenkette, direkte Berichte), `people_orgchart` ✓ | — | private Daten, Änderungsanträge, Onboarding |
| **MOD-14** Förderungen | `funding_deadlines` (Fristen und offene Nachweise), `funding_find`, `funding_get` (Tranchen, Auflagen) ✓ | — | Übergänge, Beträge, Tranchen, Nachweise abhaken |
| **MOD-08** Berichte | `reports_list`, `reports_run` (gespeicherte Berichte mit Parametern, höchstens 200 Zeilen) ✓ | — | freies SQL (`/api/preview`), Berichte anlegen, Exporte |
| **MOD-09** Dokumente | `documents_search`, `documents_read_text` | — | teilen, löschen, Aufbewahrung |
| **MOD-18** KI-Agenten | `agents_list`, `agents_last_result` | `agents_run_now` (eigene Ausführung) | einrichten, veröffentlichen |

Nicht angeboten: MOD-01, MOD-07 (Endkunden), MOD-02 (Administration),
MOD-16 (Oberfläche). Keine Werkzeuge für Benutzer, Rechte, Einstellungen,
Löschungen, Zahlungen, und nichts, was eine Nachricht an Dritte sendet oder
eine rechtlich wirksame Handlung ist (Rechnung ausstellen, Angebot senden).

### Form der Antworten

- `structuredContent` nach `outputSchema` **und** ein knapper Text;
  Standard 20 Einträge, Fortsetzung per `cursor`; `detail: "short" | "full"`.
- Jeder Datensatz mit **Link ins Modul** (die Shell kennt die öffentlichen
  Adressen), damit die Person dort prüft und abschließt.
- Fehler sagen, was fehlt: „Kunde ‚Müller‘ ist mehrdeutig — 3 Treffer:
  …“ statt 422.
- Schreibwerkzeuge nehmen einen `idempotency_key`, antworten mit dem
  Entwurf und dem Link „im Modul prüfen und abschließen“.

### Später

- **MCP-Prompts** (erscheinen in Claude als Befehle): „Tagesüberblick“,
  „Kundentermin vorbereiten“, „Woche abschließen“.
- **MCP Apps**: Angebots- oder Rechnungsentwurf als Karte im Gespräch, mit
  „In 0815 öffnen“; Kacheln aus den Summaries.

## 6. Anmeldung

| Stufe | Wie | Für |
| --- | --- | --- |
| **M1: persönlicher Zugangsschlüssel** | Nur wenn der Admin Schlüssel erlaubt hat: die Person erzeugt in „Meine KI-Apps“ einen Schlüssel (einmal angezeigt, als SHA-256 gespeichert, Ablaufdatum, nur `view` oder `view`+`edit`, jederzeit widerrufbar), eigene HMAC-Domäne `mcp-key.` | Claude, Copilot Studio; auch ein einzelnes Modul ohne PS-01 |
| **M2: OAuth 2.1 über PS-01** | PS-01 wird Autorisierungsserver: Authorization Code mit PKCE, Client-ID per **CIMD**, Zustimmungsseite (welche App, welche Module, lesen oder auch schreiben), Tokens mit Audience = MCP-Adresse des Stacks; der Endpunkt veröffentlicht Protected Resource Metadata (RFC 9728) | ChatGPT, Claude, Copilot (alle) |
| **Delegation** (AI-AGENTS-PLAN § 8) | dieselbe Prüfung wie OAuth-Tokens, Audience `mcp` | MOD-18 |

- **Nur der Admin** legt fest, **welche KI-Apps** sich verbinden dürfen
  (Liste von Client-IDs, z. B. nur Claude und Copilot). Eine App, die nicht
  auf der Liste steht, wird schon vor der Zustimmungsseite abgewiesen; die
  Zustimmung der Person ersetzt keine Freigabe.
- „Meine KI-Apps“ zeigt jeder Person ihre verbundenen Apps mit letzter
  Nutzung und „Trennen“; `manage` sieht alle.
- Wer das Unternehmen verlässt, verliert alle Verbindungen mit dem PS-01-Konto.

## 7. Einstellungen für `manage`

Eingeschaltet wird **in der Oberfläche** (Entscheidung Fachseite: einfacher
für KMU ohne IT). **Freigeben darf nur der Admin** (`manage` in MOD-18 bzw.
im einzelnen Modul): den Server, die Module, jedes Schreibwerkzeug, die
erlaubten KI-Apps und ob persönliche Zugangsschlüssel erlaubt sind. Alle
anderen nutzen nur, was freigegeben ist. Damit das nicht unbemerkt passiert: nur `manage`, mit
Bestätigungsdialog, der sagt, was nach außen geht; jede Änderung an PS-07
und als Hinweis an alle mit `manage`. Der **Betreiber** behält eine
Notbremse: `MCP_ALLOWED=false` in der Konfiguration verbietet das
Einschalten (Standard: erlaubt).

Angelehnt an Business Central:

- MCP-Server **an/aus** (Standard aus).
- Je Modul: angeboten ja/nein.
- Je Schreibwerkzeug: eingeschaltet ja/nein (Standard aus).
- Erlaubte KI-Apps.
- Persönliche Zugangsschlüssel erlaubt ja/nein (Standard aus) — ein
  Schlüssel funktioniert mit jeder App, umgeht also die Liste erlaubter
  KI-Apps; deshalb entscheidet das der Admin.
- Grenzen: Aufrufe je Person und Minute, Antwortgröße.
- Protokoll: wer, welche App, welches Werkzeug, wann, Dauer, Erfolg —
  ohne Inhalte; Änderungen über PS-07.

## 8. Datenschutz

- Was ein Werkzeug liefert, geht an den **Modellanbieter des Kunden**
  (Microsoft, Anthropic, OpenAI). Das entscheidet der Kunde mit dem
  Einschalten; die Einstellungsseite sagt es so, und je Modul kann er es
  ausschalten.
- Werkzeuge liefern nur, was die Liste braucht: kein Geburtsdatum, keine
  private Adresse, keine Bankdaten von Mitarbeitern (MOD-05 `private` nie).
- `docs/PII-MAP.md`: neuer Abschnitt „über MCP an KI-Apps“.

## 9. Invarianten (je mit Test)

1. Ohne Einschalten (oder mit `MCP_ALLOWED=false`) antwortet `/mcp` mit 404
   und ändert kein Verhalten.
2. Jedes Werkzeug nennt eine **bestehende Route**; seine Stufe kommt aus
   `access.ts` (`test/mcp.test.ts`, Copy-in, prüft beides — wie
   `access.test.ts` die Regeln).
3. `tools/list` zeigt nur Werkzeuge, deren Stufe die Person hat, und
   Schreibwerkzeuge nur, wenn eingeschaltet.
4. `readOnlyHint` ist genau dann wahr, wenn die Route `view` verlangt.
5. Eine **Sperrliste** von Routen (ausstellen, senden, zahlen, löschen,
   Rechte, Einstellungen) kann kein Werkzeug nennen — der Test scheitert.
6. Ein Token mit falscher Audience oder abgelaufen → 401; ein
   weitergereichtes Fremd-Token wird nie angenommen.
7. Jede Änderung trägt Person und KI-App in Historie und Audit.
8. Ein `idempotency_key` legt höchstens einen Entwurf an.
9. Jede Einstellung und Freigabe (Server, Module, Schreibwerkzeuge,
   KI-Apps, Schlüssel) verlangt `manage` — mit `edit` oder `view` → 403.

## 10. Tests

- Protokoll gegen einen eigenen MCP-Testclient (Spezifikation 2026-07-28,
  `initialize`, `tools/list`, `tools/call`, Fehler, Abbruch) — offline in CI.
- Je Modul `test/mcp-tools.test.ts`: jedes Werkzeug einmal mit `view`, mit
  `edit`, ohne Stufe; Antwort passt zum `outputSchema`.
- MOD-18: Sammeln, Präfixe, Filter nach Stufe, ein Modul fällt aus → seine
  Werkzeuge fehlen, der Rest geht.
- PS-01: OAuth-Ablauf mit PKCE, CIMD, Zustimmung, Audience, Widerruf.
- Von Hand vor jeder Freigabe: Claude, Copilot Studio, ChatGPT gegen einen
  Demo-Stack — und eine kleine Aufgabensammlung („Welche Rechnungen von …“),
  an der die Werkzeugbeschreibungen gemessen werden, wie Anthropic es
  empfiehlt.

## 11. Phasen

| Phase | Inhalt | Grob |
| --- | --- | --- |
| **M1** | Copy-in `server/mcp.ts` + `test/mcp.test.ts`, persönliche Zugangsschlüssel, **Lesewerkzeuge** für MOD-04, 10, 11, 12, 13; Einstellungen; ausprobiert mit Claude und Copilot Studio | 2 Wo |
| **M2** | (setzt das Grundgerüst von MOD-18 voraus) Ein Endpunkt in **MOD-18** mit `whats_waiting`, `search`, `customer_overview`; **OAuth 2.1 in PS-01** (→ ChatGPT); Lesewerkzeuge der übrigen Module | 2,5 Wo |
| **M3** | **Schreibwerkzeuge** (Entwürfe, eigene Einträge) mit Einzelfreigabe und Audit; MOD-09 eigener Endpunkt; MOD-18 nutzt den Endpunkt per Delegation | 1,5 Wo |
| **M4** | MCP-Prompts, MCP Apps (Entwurfskarten), Feinschliff der Beschreibungen anhand der Aufgabensammlung | 1 Wo |

## 12. Wo es im Repo landet

- `scripts/new-module.mjs`: `server/mcp.ts` und `test/mcp.test.ts` in
  `GUARDED`; die Vorlage in `scripts/module-template/` bekommt eine
  Beispiel-`server/mcp-tools.ts`.
- `modules/registry.json`: neue optionale Umgebungsvariable `MCP_ALLOWED`
  je Modul (Notbremse des Betreibers; eingeschaltet wird in der
  Oberfläche); MOD-18 bekommt `MCP_PUBLIC_URL` und die `peers` des Stacks.
- Jedes Modul-README: Abschnitt „MCP-Werkzeuge“.
- `docs/MCP-CONTRACT.md` neben `SHELL-CONTRACT.md` und
  `REPORTING-CONTRACT.md`: was ein Modul anbieten muss, um im Stack per MCP
  erreichbar zu sein.
- CLAUDE.md: Zeile in „Where things are“.

## 13. Entscheidungen

| Frage | Entscheidung (Fachseite) |
| --- | --- |
| Wo liegt die eine Adresse für den Stack? | In **MOD-18 „KI-Agenten“** — nicht in MOD-15, sonst wäre MOD-15 Pflicht. Einzelne Module bleiben über ihren eigenen Endpunkt erreichbar. |
| Schreibwerkzeuge der ersten Stufe | Liste in § 5 bestätigt; **jedes Werkzeug wird dokumentiert** (Modul-README, `MCP-CONTRACT.md`, Oberfläche). |
| Einschalten | **In der Oberfläche** durch `manage`, mit Bestätigung und Audit; Notbremse `MCP_ALLOWED=false` für den Betreiber. |
| Persönliche Zugangsschlüssel | Bleiben auch neben OAuth — **der Admin schaltet sie ein** (Standard aus). |
| Wer gibt frei | **Nur der Admin** (`manage`): Server, Module, Schreibwerkzeuge, KI-Apps, Schlüssel. |
