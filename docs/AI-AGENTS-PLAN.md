# KI-Agenten (MOD-18) — Plan

Status: **Fassung 5, in Umsetzung** — Phase A/M1 (MCP-Server lesend) und
Phase 0 (PS-04: Modell-Verbindungen, freigegebene Modelle, Werkzeug-Aufrufe,
`response_schema`, kein Mock-Rückfall) sind gebaut; von Phase 1 steht der
MOD-18-Kern (Agenten privat/veröffentlicht mit eigener Ausführung,
Versionen, Zeitpläne mit Zeitzone, Läufe mit Schritten und Kosten, Budget,
Berichte mit Ablage und Teilen, MCP-Werkzeuge), die Delegation über PS-01
die 0815-Module als Aktionen (lesend, über deren MCP-Server) und das
Interview mit Probelauf, die MCP-Sammeladresse `/mcp/stack` mit OAuth über
PS-01 und „Meine KI-Apps“. Damit ist Phase 1 gebaut. Von Phase 2 steht das
Konnektor-Gateway in PS-05 (MCP-Client 2026-07-28 mit OAuth 2.1, PRM, CIMD,
`iss`-Prüfung; Versionen mit Hash, Drift-Sperre bei jedem Aufruf, Anmeldung
pro Person und Firmenzugang, Tageslimit, Aufrufprotokoll) und Microsoft 365
über **Graph** (Aktionspaket) und **Work IQ** (Vorlage) mit gleichen
Aktionsnamen; MOD-18 bietet freigegebene Aktionen in Formular und Läufen an
und hat den Bildschirm „Konnektoren“ (anfragen: alle; einrichten, freigeben,
zurückziehen: nur `manage`), dazu die Lese-Werkzeuge der übrigen Module.
Offen für Phase 2 ist nur der Test gegen einen echten M365-Tenant (bisher
nachgestellte Antworten, s. § 13). Von Phase 3 stehen der Konnektor
**„Web“** (`web_search`, `web_read` ohne Browser, Website-Regel,
Firmendaten-Regel) und die **Vorschläge**: eine Schreibaktion im Lauf wird
ein Vorschlag, den nur die Person des Laufs (mit `edit`) prüft, ändert und
freigibt; erst dann führt PS-05 ihn mit ihrem Konto aus. Schreibende
Werkzeuge der 0815-Module folgen mit M3 des MCP-Plans. Dazu die
**Ereignis-Auslöser**: jedes Modul meldet seine Schreibvorgänge ohnehin an
PS-07; PS-07 reicht sie als `audit.<Modul>.<Aktion>` nur mit Datensatz,
Zeit und Verweis an PS-02 weiter, PS-02 stellt sie MOD-18 signiert zu
(Abonnement je Ereignistyp), und MOD-18 startet die wartenden Agenten —
einmal je Ereignis, höchstens 20 Läufe am Tag, der Agent liest den
Datensatz mit den Rechten seiner Person. Push und Badge: Vorschläge zählen
im Badge und kommen gesammelt, fehlgeschlagene Läufe sofort. Damit ist
Phase 3 gebaut. **Phase 4 ist gebaut**: der sichtbare Browser (PS-13), der
Konnektor „Browser“ in PS-05 mit Login-Liste, der wartende Lauf mit sofortiger
Benachrichtigung, der Bildschirm „Browser“ in MOD-18 und gemerkte Anmeldungen
(30 Tage) — Stand und offene Punkte in
[`AI-AGENTS-BROWSER.md`](./AI-AGENTS-BROWSER.md).
Grundlage ist die Recherche
in [`AI-AGENTS-RESEARCH.md`](./AI-AGENTS-RESEARCH.md). Seit Fassung 4:
**angebunden wird nur Microsoft 365** (plus jeder entfernte MCP-Server, den
der Kunde selbst freigibt); eigene Adapter für BMD, SAP oder DATEV baut
0815software nicht. Die 0815-Module erreichen Agenten über den
**0815-MCP-Server** ([`MCP-SERVER-PLAN.md`](./MCP-SERVER-PLAN.md)).
Seit Fassung 5 ist MOD-18 **das Zuhause für alles rund um KI**: Agenten,
ihre **Berichte und Ablage**, die **eine MCP-Adresse** für den ganzen Stack
und — in einer späteren Stufe — ein **sichtbarer Browser**, den der Agent
bedient ([`AI-AGENTS-BROWSER.md`](./AI-AGENTS-BROWSER.md)).
Entscheidungen in Abschnitt 14; offen ist nichts mehr (Abschnitt 15).

## 1. Worum es geht

Ein Modul, in dem ein Unternehmen **KI-Agenten** einrichtet und ihnen
**Aufträge** gibt — einmalig, nach Zeitplan oder auf Knopfdruck. Agenten
greifen über **Konnektoren** auf die 0815-Module und auf **Microsoft 365**
zu. Eingerichtet wird ein Agent in einem **Interview** mit einem
Einrichtungs-Agenten.

- **Konnektoren** sind unternehmensweit und **immer freigabepflichtig** —
  freigeben darf **nur der Admin** (Stufe `manage` in MOD-18).
- **Agenten** gibt es unternehmensweit (veröffentlicht) und privat; wer
  einen privaten Agenten hat, entscheidet selbst, ob er ihn veröffentlicht.

Beispiele, an denen sich der Umfang misst:

- „Jeden Arbeitstag 7:30: Was ist seit gestern in Support, Beschaffung und
  meinem Outlook liegen geblieben? Drei Sätze, an mich.“ (0815 + M365)
- „Am 5. jedes Monats: Fasse die überfälligen Rechnungen zusammen und
  entwirf für jede eine Erinnerungsmail in meinem Outlook.“ (MOD-04 lesen,
  Entwurf in M365)
- „Wenn ein Artikel unter Mindestbestand fällt, entwirf eine Bestellung in
  der Beschaffung.“ (MOD-03 lesen, Vorschlag in MOD-06)

### Was bewusst nicht gebaut wird

- **Eigene Adapter für BMD, SAP, DATEV, RZL.** Keiner dieser Hersteller
  liefert einen MCP-Server; ein Adapter je System wären Wochen Arbeit plus
  Pflege bei jedem Versionswechsel, abhängig von Lizenz und Version beim
  Kunden. Bei einem 0815-Kunden liegen die Geschäftsdaten ohnehin in den
  Modulen; BMD bekommt sie heute schon als Import aus MOD-04. Wer trotzdem
  einen MCP-Server für so ein System hat (von einem Partner gekauft, oder
  SAP S/4 über die Integration Suite), bindet ihn als **allgemeinen
  MCP-Konnektor** an — ohne Code von uns, mit derselben Freigabe.
- **Bildschirmsteuerung („Computer Use“).** Ein Agent, der die Oberfläche
  einer anderen Software bedient, lässt sich nicht auf „nur lesen“ oder
  „nur Vorschlag“ beschränken, braucht pro Kunde einen Windows-Rechner mit
  der Software und angemeldetem Benutzer, ist langsam, teuer, bricht bei
  jedem Oberflächen-Update und funktioniert nur mit wenigen großen
  Modellen. Wo ein Mensch daneben sitzt, leisten das die Assistenten der
  Anbieter auf dem eigenen Rechner — und die erreichen 0815 dann über den
  0815-MCP-Server. MOD-18 ist das Gegenstück: geplant, freigegeben,
  nachvollziehbar.

### Was in MOD-18 zusammenkommt

| Teil | Was | Plan |
| --- | --- | --- |
| Agenten | einrichten per Interview, privat oder veröffentlicht, Zeitpläne, Läufe | dieses Dokument |
| Berichte und Ablage | was Agenten erstellen: Berichte, Tabellen, Dateien — gesammelt, durchsuchbar, teilbar | § 11 |
| Konnektoren | 0815, Microsoft 365, freigegebene MCP-Server, Web | § 5–6 |
| MCP-Adresse des Stacks | eine Adresse, über die Copilot, Claude und ChatGPT alle Module erreichen; „Meine KI-Apps“ | [`MCP-SERVER-PLAN.md`](./MCP-SERVER-PLAN.md) |
| Browser mit Live-Ansicht | der Agent bedient eine Website, die Person sieht zu und kann übernehmen | [`AI-AGENTS-BROWSER.md`](./AI-AGENTS-BROWSER.md) |

## 2. Zwei Ebenen: Agent und Konnektor

Wie Module und Platform Services hängen die Ebenen nur in eine Richtung
voneinander ab:

```
Agent       was getan wird: Ziel, Anweisung, Zeitplan, Modell, erlaubte Aktionen
  │ nutzt freigegebene Aktionen, nur über ihren Namen
  ▼
Konnektor   womit: ein System, seine freigegebenen Aktionen, wie man sich anmeldet
  │ Zugangsdaten und Werkzeugdefinitionen liegen hier, nie im Agenten
  ▼
PS-05 (Gateway)  →  Microsoft 365 (Work IQ oder Graph) · jeder freigegebene entfernte MCP-Server
0815-Module      →  0815-MCP-Server (MCP-SERVER-PLAN.md), mit Delegation
```

- Ein Konnektor kennt keinen Agenten. Ein Agent enthält keine Zugangsdaten
  und keine URLs.
- Welche Agenten ein Konnektor betrifft, wird abgeleitet — wird eine Aktion
  gesperrt, zeigt die Übersicht sofort die betroffenen Agenten.
- Ändert sich ein System beim Kunden, wird **ein** Konnektor angepasst
  (und neu freigegeben), kein Agent.

## 3. Ist das ein Modul? (Antwort für `--justify`)

Ja. PS-04 ist eine Fähigkeit ohne Personen und Oberfläche; PS-05 hält
Verbindungen, aber nicht, wer was freigegeben hat und welche Agenten was
dürfen. Agenten, die Personen gehören, Freigaben, Zeitpläne, Läufe und
Vorschläge gehören keinem bestehenden Modul. MOD-23 „Wissen“ ist ein Wiki,
MOD-08 berichtet. Die KI-Funktionen in anderen Modulen bleiben dort.

## 4. Grundsätze

1. **Die Modelle bestimmt die Firma** (Admin in PS-04). Keine persönlichen
   Schlüssel.
2. **Ein Agent handelt mit den Rechten der Person, für die er läuft** —
   und nur mit denen, die sie zum Zeitpunkt des Laufs noch hat. Ein
   veröffentlichter Agent nimmt **nie** die Rechte seines Erstellers mit.
   Kein Servicekonto (CLAUDE.md Regel 4).
3. **Kein Konnektor ohne Freigabe, keine Änderung ohne neue Freigabe.**
   Auch nicht, wenn sich ein MCP-Server von selbst ändert (Recherche §6).
4. **Lesen ja, Schreiben nur als Vorschlag.** Jede Aktion ist `read` oder
   `write`; `write` wird ein Vorschlag, den ein Mensch freigibt. Ausnahme:
   eine Nachricht an die Person selbst.
5. **Daten aus Werkzeugen sind keine Anweisungen.** Deshalb Grundsatz 4,
   und deshalb sieht das Modell nur die *freigegebene* Beschreibung einer
   Aktion, nicht die, die ein Server gerade liefert.
6. **Zugangsdaten nie in den Chat**, auch nicht im Interview.
7. **Kein fremder Code auf unserem Server, keine Steuerung fremder
   Desktop-Software.** Lokale MCP-Programme („npx …“) werden nicht
   ausgeführt; angebunden werden Microsoft 365 und entfernte MCP-Server.
   Der Browser (später) ist kein Widerspruch: ein abgeschotteter Chromium
   je Lauf, nur fürs freigegebene Web, in einem eigenen Dienst
   ([`AI-AGENTS-BROWSER.md`](./AI-AGENTS-BROWSER.md)).
8. **Kein stilles Ersatzmodell.** Fehlt das Modell, scheitert der Lauf laut.
9. **Abgeleitet, nicht gespeichert; Geld in Cent; Historie anhängend**
   (CLAUDE.md Regel 3) — Kosten, Kontingente, nächster Lauf, Zustand.
10. **Keine Agenten für Personalentscheidungen** (Bewerberauswahl,
    Leistungsbewertung): das wäre Hochrisiko-KI nach AI Act Anhang III.
    Das Interview lehnt solche Ziele ab; die Grenze steht im README.

## 5. Konnektoren

| Art | Wofür | Aktionen kommen aus | Umsetzung |
| --- | --- | --- | --- |
| **0815-Module** (eingebaut) | MOD-01 … MOD-17 | die Werkzeuge des **0815-MCP-Servers** — dieselben, die Claude oder Copilot des Kunden sehen | MOD-18 ist ein MCP-Client wie jeder andere, angemeldet per Delegation (§ 8); freigegeben, indem **der Admin** den MCP-Server und je Modul einschaltet (MCP-SERVER-PLAN § 7); die Rechte setzt das Modul selbst durch |
| **Microsoft 365** | Mail, Kalender, Dateien, Teams, Personen | Vorlage mit geprüfter Aktionsauswahl | **Graph** (PS-05 `microsoft`, OAuth) **und Work IQ** (MCP, offiziell) — beide gebaut und getestet, parallel verfügbar |
| **Allgemeiner MCP-Server** | alles, was der Kunde selbst mitbringt: Business Central, Google Workspace, HubSpot, ein gekaufter BMD- oder SAP-MCP-Server, das S/4-Gateway der Integration Suite | `tools/list` des Servers, vom Admin einzeln ausgewählt | MCP-Client in PS-05, Spezifikation **2026-07-28**, Streamable HTTP, OAuth 2.1 |
| **Web** (Phase 3) | Recherche im offenen Web ohne Browser | `web_search` (anbieterneutral, zuerst Brave), `web_read` | PS-05, Egress-Prüfung, Liste erlaubter Websites — [`AI-AGENTS-BROWSER.md`](./AI-AGENTS-BROWSER.md) § 4 Stufe 1 |
| **Browser** (Phase 4) | Websites bedienen, auch mit Anmeldung; Umsetzung prüfen | `browser_*`-Werkzeuge über PS-13 | eigener Dienst PS-13 (Chromium + Playwright MCP), Live-Ansicht, Übernahme zum Anmelden — [`AI-AGENTS-BROWSER.md`](./AI-AGENTS-BROWSER.md) § 4 Stufe 2 |

Wir liefern **eine** gründlich getestete Vorlage (M365) und den allgemeinen
Weg. Weitere Vorlagen (Adresse und empfohlene Aktionsauswahl vorausgefüllt)
sind reine Daten und können ohne Release dazukommen; getestet und gepflegt
wird nur M365.

### Microsoft 365 im Detail

| Lesen | Schreiben (immer als Vorschlag bzw. Entwurf) |
| --- | --- |
| Mails suchen und lesen, Kalender, freie Zeiten, Dateien in OneDrive/SharePoint suchen und lesen, Teams-Nachrichten, Personen im Unternehmen | **Mailentwurf** im eigenen Postfach (nicht senden), Termin-Vorschlag, Datei ablegen, Teams-Nachricht an sich selbst |

- **Anmeldung pro Person**: jede Person verbindet ihr eigenes Microsoft-
  Konto; Microsoft setzt durch, was sie sehen darf. Ein Mailentwurf liegt
  in ihrem Postfach, gesendet wird er von ihr.
- **Work IQ oder Graph**: Work IQ ist ein Endpunkt mit Microsofts eigener
  Suche, Abrechnung nach Verbrauch, Lizenzlage widersprüchlich dokumentiert.
  Graph ist lizenzfrei und vorhersehbar, aber mehr Eigenarbeit. **Beide
  werden gebaut und sind parallel verfügbar** (Entscheidung Fachseite):
  Graph funktioniert in jedem M365-Firmenkonto, Work IQ für Kunden mit
  Copilot — ohne Work IQ wäre 0815 für sie keine Option, und künftig
  dürften die meisten Copilot haben. Der Admin wählt bei der Einrichtung
  je Konnektor; der Agent merkt keinen Unterschied, weil beide
  dieselben Aktionsnamen bekommen (`m365.mail_search`, `m365.mail_draft` …).
- Getestet gegen einen Test-Tenant (Business Premium, mit und ohne Copilot)
  und gegen aufgezeichnete Antworten in CI.

### Anmeldung: pro Person oder Firmenzugang

- **Pro Person (Standard)** — M365 und jeder MCP-Server mit OAuth: einmal
  freigegeben, jede Person verbindet ihr **eigenes** Konto.
- **Firmenzugang** — nur wo ein MCP-Server keinen persönlichen Zugang kennt:
  dann legt die Freigabe fest, **wer** den Konnektor nutzen darf (alle /
  Gruppen / Personen). Das Protokoll nennt die Person, für die der Lauf war.

### Kosten und Kontingente

Je Konnektor optional Tageslimit an Aufrufen und Kosten je Aufruf (Work IQ
wird nach Verbrauch abgerechnet, Business Central kündigt Gebühren an,
Google hat 5 000 Anfragen/Tag gratis). Verbrauch abgeleitet aus dem
Aufrufprotokoll.

## 6. Freigabe von Konnektoren

Ablauf, angelehnt an ChatGPT Enterprise und Claude Enterprise (Recherche §5):

```
Anfrage ──► Entwurf ──► Test ──► Freigabe ──► aktiv
 (`edit`,     (Admin:     (Admin:    (nur Admin)       │
  auch aus    Adresse,    Testaufruf                   │ Änderung am Server erkannt
  Interview)  Anmeldung,  je Aktion)                   ▼
              Aktionen)                            gesperrt ──► neue Version ──► Freigabe
```

- **Freigeben darf nur der Admin** (Entscheidung Fachseite): wer in MOD-18
  `manage` hat — vergeben über PS-01, im Einzelbetrieb der lokale Admin.
  Alle anderen können einen Konnektor nur **anfragen**. Das gilt für jede
  Freigabe: neue Konnektoren, neue Versionen, Website-Listen von Web und
  Browser, Firmenzugänge. Es lässt sich nicht an `edit` delegieren und
  nicht abschalten.
- **Versionen**: jede Freigabe gilt für genau eine Version — Adresse,
  Anmeldeart, ausgewählte Aktionen, je Aktion Name, Beschreibung, Schema,
  `read`/`write`, Personendaten ja/nein. Die Version wird **gehasht und
  festgeschrieben**.
- **Gateway setzt durch** (PS-05, nicht nur das Modul): nur Aktionen der
  aktiven Version passieren. Liefert ein MCP-Server bei `tools/list` eine
  abweichende Definition, wird die Aktion **gesperrt**, der Konnektor
  „Änderung wartet auf Prüfung“, und die Prüfung zeigt den Unterschied.
- **Beschreibung für das Modell**: der Admin sieht bei der Freigabe den Text,
  den das Modell lesen wird, und kann ihn kürzen oder ersetzen. Gesendet
  wird nur der freigegebene Text (Schutz gegen Tool Poisoning).
- **Einstufung**: eine Aktion darf nur strenger eingestuft werden, als das
  System sie anbietet (`GET` bleibt `read`, ein `POST` nur nach
  ausdrücklicher Prüfung `read`).
- **Zurückziehen** wirkt sofort; laufende Läufe scheitern beim nächsten
  Aufruf mit Grund.
- Jede Freigabe, Sperre und Änderung geht an PS-07 (Audit) mit `actorOf`.

## 7. Agenten: privat, geteilt, veröffentlicht

| Sichtbarkeit | Wer sieht und nutzt | Freigabe |
| --- | --- | --- |
| **privat** (Standard) | nur die Person | keine |
| **veröffentlicht** | alle mit `view` im Modul, im Katalog „Agenten der Firma“ | nein — die Person entscheidet (Entscheidung Fachseite); `manage` kann zurückziehen; **kein** Schalter „Veröffentlichen braucht Freigabe“ — die Sicherheitsgrenze ist die Konnektor-Freigabe, ein veröffentlichter Agent läuft immer mit den Rechten der Person, die ihn nutzt |

Ein **veröffentlichter Agent ist eine Vorlage**: wer ihn nutzt, bekommt
eine eigene Ausführung mit eigenem Zeitplan, **eigenen Rechten** und
eigenen Konto-Verbindungen. Die Erstellerin teilt ihre Idee, nie ihren
Zugang. Ändert sie den Agenten, sehen Nutzende „neue Fassung verfügbar“ und
übernehmen sie bewusst — eine Änderung an Anweisung oder Aktionen schleicht
sich nicht in fremde Läufe.

Ein Agent kann nur freigegebene Konnektoren nutzen. Privat oder öffentlich
ändert daran nichts — die Konnektor-Freigabe ist die Sicherheitsgrenze, die
Agenten-Sichtbarkeit ist Organisation.

## 8. Rechte ohne angemeldete Person

Ein geplanter Lauf um 7:30 hat keine Sitzung.

- **0815-Module**: PS-01 stellt beim Speichern eine **Delegation** aus —
  widerrufbar, nur die genannten Module, eigene HMAC-Domäne `delegation.`
  (`mac-domains.test.ts`). Der 0815-MCP-Server nimmt sie an wie ein
  OAuth-Token (Audience `mcp`, MCP-SERVER-PLAN § 6) und prüft vor jedem
  Werkzeug die aktuelle Stufe.
- **Welche Module überhaupt**: jedes Modul ist für Agenten **aus**, bis
  die Administration es in MOD-18 bewusst einschaltet („Module für
  Agenten“, je Modul, mit Verlauf). Ein ausgeschaltetes Modul wird weder
  angeboten noch in die Delegation geschrieben noch aufgerufen; Ausschalten
  wirkt beim nächsten Schritt eines laufenden Agenten. Der MCP-Schalter im
  Modul selbst muss zusätzlich an sein.
- **Konnektoren mit Anmeldung pro Person**: das Refresh-Token der Person
  liegt verschlüsselt in PS-05; widerruft sie die Verbindung oder sperrt
  die IT das Konto, scheitert der Lauf mit Grund.
- **Firmenzugang**: vor jedem Aufruf prüft MOD-18, ob die Person laut
  Freigabe den Konnektor noch nutzen darf.
- Wer das Unternehmen verlässt: Delegation weg, Verbindungen weg, Agenten
  pausiert — veröffentlichte Agenten bleiben als Vorlage, `manage` bekommt
  sie zugeordnet.

## 9. Einrichtung per Interview

„Neuer Agent“ öffnet ein Gespräch mit dem Einrichtungs-Agenten. Er fragt
nur, was eine erste Beschreibung offen lässt (wie Copilot Studio: je
genauer die Beschreibung, desto weniger Fragen):

1. **Ziel** — was soll am Ende anders sein?
2. **Auslöser** — einmalig, regelmäßig (Vorschlag mit den nächsten
   Terminen), auf Knopfdruck, bei einem Ereignis.
3. **Daten** — schlägt passende **freigegebene** Konnektoren und Aktionen
   vor. Fehlt einer, legt er eine **Konnektor-Anfrage** an (an `manage`,
   ohne Zugangsdaten). Der Agent kann als Entwurf gespeichert werden und
   wartet auf die Freigabe.
4. **Ergebnis** — im Modul, an mich, als Datei, als Vorschlag in einem Modul.
5. **Grenzen** — Schreibaktionen, wer freigibt, Kosten je Lauf.
6. **Probelauf** — alle Schreibaktionen als Vorschlag; passt das Ergebnis?
7. **Privat oder veröffentlichen?**

Am Ende steht ein gegen das Agenten-Schema geprüfter Entwurf (PS-04
`response_schema`), angezeigt als Formular. **Gespeichert wird nur, was die
Person im Formular bestätigt**; was sie nicht darf, lehnt `server/access.ts`
ab, nicht der Prompt. Mit dem Mock-Modell ist das Interview ein festes
Skript — bedienbar und testbar ohne KI-Dienst.

Beim ersten Agenten einer Person zeigt das Interview kurz, was ein Agent
kann und nicht kann (Hilfe zur KI-Kompetenz nach AI Act Art. 4; ersetzt
keine Schulung).

## 10. Plattform-Erweiterungen

### PS-04 (Modelle)

Wie Fassung 2: Modell-Verbindungen verschlüsselt statt Umgebungsvariablen,
Art `openai-compatible`, freigegebene Modelle mit Preis, Budget und Merkmal
„darf Personendaten erhalten“, normalisierte Werkzeug-Aufrufe, strukturierte
Antwort (`response_schema`), kein Mock-Rückfall bei benanntem Modell.

### PS-05 (wird das Konnektor-Gateway)

1. **MCP-Client** (ohne Bibliothek, Regel 6): Streamable HTTP, JSON-RPC,
   `initialize`, `tools/list`, `tools/call`; OAuth 2.1 mit Protected
   Resource Metadata (RFC 9728), Aussteller-Prüfung (RFC 9207), **Client ID
   Metadata Document** statt Dynamic Client Registration. Getestet gegen
   einen lokalen Referenzserver und aufgezeichnete Antworten.
2. **Konnektor-Versionen** mit festgeschriebenen Aktionsdefinitionen (Hash),
   Sperre bei Abweichung, Durchsetzung bei jedem Aufruf.
3. **Verbindungen pro Person** zu einem Konnektor (OAuth, Refresh-Token
   verschlüsselt) neben dem Firmenzugang.
4. **Microsoft 365**: Vorlage für Work IQ (MCP) und Aktionspaket über den
   vorhandenen Anbieter `microsoft` (Graph), mit gemeinsamen Aktionsnamen.
5. **Maschinen-Aufrufer** mit Scope `connectors` (gebaut: nur MOD-18 hat
   ihn); welche Aktion wer nutzen darf, entscheidet die freigegebene Fassung
   pro Konnektor. Der allgemeine Proxy bleibt dem Admin vorbehalten.
6. **Egress** wie heute: private Adressen nur über `EGRESS_ALLOW_HOSTS` —
   für einen MCP-Server im Firmennetz trägt die IT ihn dort ein.
7. **Aufrufprotokoll**: wer, für welchen Lauf, welche Aktion, Dauer,
   Ergebnis-Größe — nicht der Inhalt.

PS-05 bleibt modul-agnostisch: es kennt Konnektoren und Aufrufer, keine
Agenten und kein MOD-18.

### PS-01

Delegation (§ 8).

## 11. Das Modul MOD-18

`modules/mod-18-ai-agents`, Port 3018, Oberfläche **„KI-Agenten“**.

### Zugriffsstufen (`server/access.ts`)

| Stufe | darf |
| --- | --- |
| `view` | veröffentlichte Agenten sehen und für sich nutzen (eigene Ausführung), eigene Läufe und Ergebnisse sehen, Konnektor-Übersicht sehen, eigene Konten mit Konnektoren verbinden |
| `edit` | eigene Agenten einrichten (Interview), ändern, veröffentlichen, pausieren; Konnektor-Anfragen stellen; Vorschläge aus eigenen Läufen freigeben, wo das Zielmodul keine Vier-Augen-Regel hat |
| `manage` | Konnektoren einrichten, testen, freigeben, sperren; Anfragen erledigen; veröffentlichte Agenten zurückziehen; Budgets; alle Agenten sehen und pausieren |

Zeilenregeln in `server/ownership.ts`: einen Agenten ändert nur seine
Erstellerin bzw. sein Ersteller oder `manage`; eine Ausführung gehört der
Person, für die sie läuft; Läufe sind nie änderbar, nur abbrechbar.

### Läufe im Hintergrund

Ein Lauf blockiert nie die Oberfläche oder die anderen Module: Starten
antwortet sofort, die Schleife läuft in einem eigenen Arbeitsprozess von
MOD-18 mit Höchstzahl paralleler Läufe, Aufrufe an Module sind je Lauf
gebremst, und was eine Person braucht (Bestätigung, Anmeldung) erfährt sie
über Badge, Shell und PS-03 dort, wo sie gerade arbeitet. Details in
[`AI-AGENTS-BROWSER.md`](./AI-AGENTS-BROWSER.md) § 4c.

### Zeitpläne

Einmalig, Cron mit Zeitzone (`CRON_TZ=Europe/Vienna 45 7 * * 1-5`),
manuell, bei einem Ereignis (über PS-07 → PS-02, s. MOD-18-README). Tick im Modul wie die MOD-11-
Erinnerungen; höchstens ein Lauf je `(Ausführung, geplanter Zeitpunkt)`;
verpasste Termine laufen einmal nach, nicht für jeden Termin. Cron-Parser
selbst geschrieben, Zeitzonen über `Intl`, Sommerzeit getestet.

### Berichte und Ablage

Was ein Agent erstellt, ist nicht nur ein Text im Lauf, sondern ein
**Bericht** in der Ablage von MOD-18 — der Ort, an dem man die Arbeit der
Agenten wiederfindet.

- **Ein Bericht** hat Titel, Agent, Lauf, Erstellzeit, Inhalt (Markdown mit
  Tabellen; Diagramme als SVG, wie MOD-08 sie zeichnet) und Anhänge
  (CSV, PDF, Dateien aus dem Lauf, in PS-06 oder lokal im Modul).
- **Je wiederkehrendem Agenten eine Reihe**: der Bericht vom Montag neben
  dem vom letzten Montag, mit „was hat sich geändert“ (abgeleitet durch
  Vergleich, nicht gespeichert).
- **Sichtbarkeit** wie beim Agenten: privat, für benannte Personen, oder
  für alle mit `view` — die Person entscheidet. Ein Bericht enthält nur,
  was die Person im Lauf sehen durfte; wer ihn sieht, sieht dieselben
  Daten. Deshalb fragt „Für alle freigeben“ ausdrücklich nach.
- **Suche** über Berichte (PS-09, sonst lokal), Filter nach Agent und Zeit.
- **Weitergeben**: „in MOD-09 ablegen“ (Dokumentenverwaltung mit
  Aufbewahrungsfristen), „per Mail an mich“, Link; über den MCP-Server
  kann auch Copilot oder Claude einen Bericht abrufen (`agents_last_result`).
- Berichte sind **unveränderlich**; ein neuer Lauf erzeugt einen neuen
  Bericht. Löschen nur durch Eigentümer oder `manage`, mit Audit; die
  Aufbewahrungsfrist der Läufe gilt nicht für Berichte, die jemand
  ausdrücklich behalten hat.
- Shell-Zusammenfassung: „neue Berichte für mich“ als Liste.

### Datenschutz und Transparenz

- Aktionen mit Personendaten nur für Agenten auf Modellen mit dem Merkmal
  „darf Personendaten erhalten“ — geprüft im Modul.
- Inhalt von Läufen und Interviews wird nach `RUN_RETENTION_DAYS`
  (Standard 90) gelöscht; wer, wann, Tokens, Kosten bleiben.
- Was an Dritte geht (Mail an Kunden), geht nie von selbst: ein Mensch sieht den
  genauen Text, kann ihn ändern und gibt ihn unter eigenem Namen frei. Einen
  Hinweis „mit KI erstellt“ setzt das Modul **nicht** — anders als hier zuerst
  geplant. Art. 50 AI Act verlangt ihn, wo jemand direkt mit einem KI-System
  spricht (Abs. 1) und bei Texten, die die Öffentlichkeit über Angelegenheiten von
  öffentlichem Interesse informieren und die niemand geprüft hat (Abs. 4); eine
  geprüfte und freigegebene Mail ist nach unserer Lesart beides nicht. Das ist
  keine Rechtsberatung: Wer den Hinweis will oder zugesagt hat, schreibt ihn in
  das Ziel des Agenten („schließe jede Mail mit …“) und sieht ihn dann im
  Vorschlag, oder beim Freigeben in den Text.
- `docs/PII-MAP.md`: Abschnitt MOD-18 und die neuen PS-05-Daten.

### Invarianten (im README, je mit Test)

1. Kosten = Σ Tokens × Preis zum Laufzeitpunkt + Σ Konnektor-Aufrufkosten,
   in Cent, abgeleitet.
2. Höchstens ein Lauf je `(Ausführung, geplanter Zeitpunkt)`.
3. Kein Lauf über dem Budget; Abbruch, sobald es überschritten ist.
4. Keine Aktion eines nicht freigegebenen Konnektors oder einer nicht
   aktiven Version — im Gateway durchgesetzt.
5. Eine abweichende Werkzeugdefinition sperrt die Aktion, bis eine neue
   Version freigegeben ist.
6. Keine Aktion über den aktuellen Rechten der Person, für die der Lauf ist;
   ein veröffentlichter Agent läuft nie mit den Rechten seines Erstellers.
7. Keine `write`-Aktion ohne freigegebenen Vorschlag.
8. Ein Agent enthält keine Zugangsdaten; ein Konnektor kennt keinen Agenten.
9. Kein Agent wird gespeichert, den die Person nicht im Formular bestätigt hat.
10. Lauf-, Freigabe- und Schritthistorie nur anhängend.
11. Fehlendes Modell → Lauf `failed` mit Grund, nie Mock.
12. Konnektoren freigeben, sperren, Versionen und Website-Listen ändern
    verlangt `manage` — mit `edit` oder `view` → 403; anfragen geht mit `edit`.

### Registry-Eintrag (Entwurf)

```json
{
  "id": "mod-18-ai-agents", "n": "MOD-18", "slug": "ai-agents",
  "title": "AI Agents", "label": "KI-Agenten", "defaultPort": 3018,
  "services": {
    "required": [],
    "optional": ["ps-01-identity", "ps-02-workflow-engine", "ps-03-notification-hub",
                 "ps-04-ai-platform", "ps-05-integration-hub", "ps-06-file-storage",
                 "ps-07-audit-log", "ps-09-search", "ps-13-browser"]
  },
  "peers": ["mod-03-…", "mod-04-…", "… alle Module mit /mcp im Stack"],
  "grants": {
    "ps-04-ai-platform": ["chat", "models:read"],
    "ps-05-integration-hub": ["connectors:manage", "connector:*"],
    "ps-01-identity": ["delegation"],
    "ps-03-notification-hub": ["send"],
    "ps-07-audit-log": ["events"],
    "ps-13-browser": ["sessions"]
  },
  "env": { "optional": ["AGENT_TICK_SECONDS", "RUN_RETENTION_DAYS", "AGENT_MAX_PARALLEL_RUNS",
                        "MCP_PUBLIC_URL", "MCP_ALLOWED"],
           "secrets": ["ADMIN_PASSWORD", "SESSION_SECRET"] }
}
```

Ohne `AI_URL` läuft MOD-18 mit dem Mock-Modell (entschieden) — sichtbar
als „Demo-Modell“ gekennzeichnet; Invariante 11 gilt dagegen, wenn PS-04
angebunden ist und ein gewähltes Modell fehlt: dann `failed`, nie still
Mock. Ohne `INTEGRATION_URL` nur die eingebauten 0815-Konnektoren, ohne
`BROWSER_URL` kein Browser-Konnektor (der Konnektor „Web“ braucht nur
PS-05). Die `*_URL` der Dienste ergeben sich wie bei allen Modulen aus
`services`; `MCP_PUBLIC_URL` ist die Adresse, die Copilot, Claude und
ChatGPT erreichen. PS-13 bekommt einen eigenen Registry-Eintrag unter
`platform/` (Container mit Ressourcengrenzen, nur Internet).

## 12. Oberfläche „KI-Agenten“

- **Agenten** — zwei Reiter: *Meine* und *Agenten der Firma* (Katalog).
  Karte: Ziel in einem Satz, Modell, Zeitplan und nächster Lauf, letzter
  Status, Monatskosten, benutzte Konnektoren als Abzeichen (rot, wenn einer
  gesperrt ist). „Neuer Agent“ → Interview. Im Katalog: „Für mich nutzen“.
- **Konnektoren** — Karte: System, Weg (0815 / M365 / MCP),
  Zustand (aktiv · Änderung wartet auf Prüfung · Fehler · Entwurf), Version
  und wer sie wann freigegeben hat, Aktionen (davon schreibend), Anmeldung
  (pro Person — „mein Konto verbinden“ — oder Firmenzugang), **welche
  Agenten ihn nutzen**, Verbrauch heute/Monat. Darunter offene Anfragen.
- **Freigaben** (`manage`) — Konnektor-Entwürfe und erkannte Änderungen mit
  Gegenüberstellung alt/neu; *Vorschläge* aus Läufen für alle, die
  freigeben dürfen.
- **Berichte** — die Ablage: Liste und Reihen je Agent, Suche, Bericht mit
  Anhängen, „was hat sich geändert“, teilen, in MOD-09 ablegen.
- **Lauf** — Ergebnis, darunter jeder Schritt mit Aktion, Ein- und Ausgabe,
  Tokens und Cent; bei Browser-Läufen das Feld **Bildschirm** mit
  Live-Ansicht, Anhalten, Übernehmen, Bestätigungen (später).
- **Meine KI-Apps** — verbundene Assistenten (Claude, Copilot, ChatGPT) mit
  letzter Nutzung und „Trennen“; persönliche Zugangsschlüssel.
- **Einstellungen** (`manage`) — Modelle (aus PS-04), Budgets,
  **MCP-Server** ein/aus, Module und Schreibwerkzeuge einzeln, erlaubte
  KI-Apps (MCP-SERVER-PLAN § 7).
- Shell-Zusammenfassung: gesperrte Konnektoren und fehlgeschlagene Läufe
  (`bad`), wartende Freigaben, Vorschläge und Anfragen, Budget > 80 % (`warn`).

## 13. Phasen

Der **0815-MCP-Server kommt zuerst** (eigener Plan): er nützt sofort jedem
Kunden mit Claude, ChatGPT oder Copilot, auch ohne MOD-18, und MOD-18
braucht ihn für die 0815-Konnektoren.

| Phase | Inhalt | Grob |
| --- | --- | --- |
| A | **0815-MCP-Server** — siehe [`MCP-SERVER-PLAN.md`](./MCP-SERVER-PLAN.md) | dort |
| 0 | **PS-04**: Modell-Verbindungen, `openai-compatible`, freigegebene Modelle, Werkzeug-Aufrufe, `response_schema`, kein Mock-Rückfall | 1–1,5 Wo |
| 1 | **MOD-18 Kern**: Agenten privat/veröffentlicht mit eigener Ausführung, Interview mit Probelauf, Zeitpläne, Läufe, Kosten, 0815-Konnektoren über den 0815-MCP-Server mit Delegation, Übersichten, **Berichte und Ablage**, **MCP-Sammeladresse** (MCP-Plan M2) mit „Meine KI-Apps“ | 4,5 Wo |
| 2 | **Konnektor-Gateway in PS-05**: Versionen mit Hash, Freigabe-Ablauf, allgemeiner MCP-Client (2026-07-28, OAuth 2.1, CIMD), Anmeldung pro Person; **Microsoft 365** (Work IQ und Graph) | 3 Wo |
| 3 | Vorschläge mit Freigabe in den Zielmodulen, Ereignis-Auslöser (PS-02), Push/Badge; Konnektor **„Web“** (`web_search`, `web_read`, ohne Browser) | 3 Wo |
| 4 | **Browser mit Live-Ansicht**: Dienst PS-13 „Browser“ (abgeschotteter Chromium), Anmelden per Übernahme, gemerkte Anmeldungen, Bestätigungen — siehe [`AI-AGENTS-BROWSER.md`](./AI-AGENTS-BROWSER.md) | 4–5 Wo |

Die MCP-Sammeladresse (MCP-Plan Phase M2) und die Berichte gehören zu
Phase 1, weil sie das Grundgerüst von MOD-18 brauchen.

Für Phase 2 braucht es einen **M365-Test-Tenant** (Business Premium, mit und
ohne Copilot-Lizenz); ohne ihn nur aufgezeichnete Antworten — CLAUDE.md
Regel 7 verlangt mehr.

## 14. Entscheidungen

| Frage | Entscheidung (Fachseite) |
| --- | --- |
| Modelle | Nur die Firma bestimmt sie (Admin in PS-04). |
| Womit beginnen | Agenten selbst einrichten per Interview, Konnektoren, Übersichten. |
| Ebenen | Agent und Konnektor getrennt, Agent → Konnektor. |
| Oberfläche | „KI-Agenten“ |
| Systeme | **Nur Microsoft 365** wird angebunden und gepflegt; alles andere über den allgemeinen MCP-Konnektor, den der Kunde selbst befüllt. |
| Andere Richtung | 0815software stellt **selbst einen MCP-Server** bereit (eigener Plan). |
| Bildschirmsteuerung | Keine Steuerung fremder Desktop-Software. |
| Zuhause für KI | **MOD-18** ist der Ort für Agenten, ihre Berichte, die MCP-Adresse des Stacks und später den Browser. |
| Browser | Gewünscht: ein Browser, den der Agent bedient und den man live sieht — eingeordnet in `AI-AGENTS-BROWSER.md`, als letzte Stufe. |
| Konnektoren | Unternehmensweit, Freigabe Pflicht. |
| Microsoft 365 | **Graph und Work IQ parallel**, beide gebaut und getestet; der Admin wählt je Konnektor. |
| Veröffentlichen von Agenten | Entscheidet die Person; **kein** zusätzlicher Freigabe-Schalter; der Admin kann zurückziehen. |
| Wer gibt frei | **Nur der Admin** (`manage`) — bei Konnektoren und beim MCP-Server; alle anderen fragen an. Keine Vier-Augen-Regel. |
| Websites bei Web und Browser | Der Admin gibt mit einer **Regel** frei, nicht Website für Website: „alle öffentlichen“ (mit Sperrliste) für Recherche oder eine Liste; nur Liste bei Firmendaten im selben Lauf und zum Anmelden; Selbst-Bestätigen neuer Anmelde-Websites einschaltbar, Standard aus (AI-AGENTS-BROWSER § 4, § 4b). |
| Agenten | Unternehmensweit veröffentlicht und privat; die Person entscheidet über die Veröffentlichung. |
| Ohne PS-04 | Nur Mock-Modell (als Demo gekennzeichnet). |
| MCP-Adresse | Liegt in MOD-18, nicht in MOD-15; eingeschaltet in der Oberfläche, Notbremse `MCP_ALLOWED=false` (MCP-SERVER-PLAN § 13). |
| Reihenfolge Browser | Erst „Web lesen“ ohne Browser (Phase 3), dann der sichtbare Browser (Phase 4). |
| Browser-Unterbau | **Playwright MCP** in einem eigenen Dienst PS-13. |
| Websuche | Anbieterneutral, zuerst **Brave Search API**. |
| Anmelden im Browser | Der Agent erkennt Anmeldeseiten, ein Mensch übernimmt — **nur die Person, für die der Lauf läuft**; gemerkte Anmeldungen höchstens **30 Tage**. |
| Nebenbei | Läufe laufen im Hintergrund; 0815 bleibt währenddessen voll benutzbar (AI-AGENTS-BROWSER § 4c). |
| Entwickler-Agenten | Vorerst weggelassen (§ 16). |

## 15. Noch offen

Nichts. Zuletzt entschieden: M365 über **Graph und Work IQ parallel**
(es gibt noch keine Kunden, deren Lizenzlage den Weg vorgäbe), und
**kein** Schalter „Veröffentlichen braucht Freigabe“.

## 16. Entwickler-Agenten — eingeordnet, nicht geplant

Frage der Fachseite: soll es Agenten geben, die **Software entwickeln**?
Bisher ist das **nicht** geplant. Einordnung:

- Ein Agent, der Code schreibt, braucht mehr als ein Modell: eine
  abgeschottete Umgebung, in der Code **ausgeführt** wird, ein Repository,
  Build-Werkzeuge, Paket-Downloads (Lieferkettenrisiko), eine Vorschau-
  Umgebung, Review und einen kontrollierten Weg in den Betrieb. Das ist ein
  eigenes Produkt — genau das, was Claude Code, OpenAI Codex oder der
  GitHub-Copilot-Coding-Agent sind. Es nachzubauen wären Monate, gegen
  spezialisierte Anbieter.
- **Empfehlung: nicht selbst bauen, sondern andocken.**
  1. Entwickelt wird mit einem Coding-Agenten, den der Kunde oder sein
     Dienstleister ohnehin nutzt. Das 0815-Repo ist dafür gebaut (CLAUDE.md,
     Copy-ins, Drift- und Registry-Tests, `new-module.mjs`; siehe
     ODOO-GAP-ANALYSIS § 4).
  2. MOD-18 kann den Auftrag **übergeben**: über einen freigegebenen
     MCP-Konnektor (z. B. den offiziellen GitHub-MCP-Server: Issue anlegen
     und dem Coding-Agenten zuweisen) — als Vorschlag mit Freigabe, wie jede
     Schreibaktion.
  3. MOD-18 **prüft das Ergebnis**: der Prüf-Agent öffnet die Vorschau im
     Browser und legt das Prüfprotokoll ab (AI-AGENTS-BROWSER § 4a).
  4. Übernommen in den Betrieb wird nur nach menschlicher Abnahme.
- So entsteht der Ablauf „beauftragen → entwickeln lassen → im Browser
  prüfen → Bericht“, ohne dass 0815 fremden Code ausführt (Grundsatz 7).

**Entscheidung Fachseite: vorerst weggelassen.**

**Und „ein neues Modul generieren“?** `scripts/new-module.mjs` erzeugt ein
**Gerüst**: die Copy-ins (Anmeldung, Zugriffsstufen, Härtung, Tests), einen
Registry-Eintrag und eine **Beispiel-Fachlichkeit**, die ausdrücklich
ersetzt werden muss. Der Generator prüft vorher, ob das Thema nicht schon
zu einem Modul gehört. Was danach kommt — die eigentliche Fachlichkeit,
`server/access.ts`, README mit Invarianten, Tests — ist Programmierarbeit.
Ein Agent in MOD-18 könnte den Generator also aufrufen, hätte danach aber
nur das Beispiel-Modul; „ein Modul generieren“ heißt in Wahrheit „ein Modul
entwickeln“, also genau der Coding-Agent von oben, mit Code-Ausführung,
Build, Vorschau und Review. Dazu kommt: ein neues Modul ist ein eigener
Dienst im Stack des Kunden (Container, Port, Registry, Backups) — das
einzuspielen ist Betrieb, nicht Bedienung. **Deshalb nicht in MOD-18.**
Der realistische Weg bleibt: ein Coding-Agent entwickelt gegen dieses Repo
(dafür ist der Generator gebaut), MOD-18 prüft das Ergebnis im Browser.
