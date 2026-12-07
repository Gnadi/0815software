# KI-Agenten (MOD-18) — Plan

Status: **Plan, nicht umgesetzt — Fassung 3.** Grundlage ist die Recherche
in [`AI-AGENTS-RESEARCH.md`](./AI-AGENTS-RESEARCH.md). Entscheidungen der
Fachseite in Abschnitt 13, noch offene Fragen in Abschnitt 14.

## 1. Worum es geht

Ein Modul, in dem ein Unternehmen **KI-Agenten** einrichtet und ihnen
**Aufträge** gibt — einmalig, nach Zeitplan oder auf Knopfdruck. Agenten
greifen über **Konnektoren** auf die 0815-Module und auf die übrige Software
des Kunden zu: Microsoft 365, BMD, SAP und was sonst im Haus läuft.
Eingerichtet wird ein Agent in einem **Interview** mit einem
Einrichtungs-Agenten.

- **Konnektoren** sind unternehmensweit und **immer freigabepflichtig**.
- **Agenten** gibt es unternehmensweit (veröffentlicht) und privat; wer
  einen privaten Agenten hat, entscheidet selbst, ob er ihn veröffentlicht.

Beispiele, an denen sich der Umfang misst:

- „Jeden Arbeitstag 7:30: Was ist seit gestern in Support, Beschaffung und
  meinem Outlook liegen geblieben? Drei Sätze, an mich.“ (0815 + M365)
- „Am 5. jedes Monats: Vergleiche die offenen Posten in BMD mit den
  Mahnungen in der Fakturierung und schlage Mahntexte vor.“ (BMD lesen,
  Vorschlag in MOD-04)
- „Wenn in SAP Business One ein Artikel unter Mindestbestand fällt, entwirf
  eine Bestellung in der Beschaffung.“ (SAP lesen, Vorschlag in MOD-06)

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
PS-05 (Gateway)  →  MCP-Server · eigener Adapter (BMD, SAP B1 …) · REST/OData · 0815-Modul-API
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
7. **Kein fremder Code auf unserem Server.** Lokale MCP-Programme
   („npx …“) werden nicht ausgeführt; angebunden werden entfernte
   MCP-Server, eigene Adapter und HTTP-APIs.
8. **Kein stilles Ersatzmodell.** Fehlt das Modell, scheitert der Lauf laut.
9. **Abgeleitet, nicht gespeichert; Geld in Cent; Historie anhängend**
   (CLAUDE.md Regel 3) — Kosten, Kontingente, nächster Lauf, Zustand.
10. **Keine Agenten für Personalentscheidungen** (Bewerberauswahl,
    Leistungsbewertung): das wäre Hochrisiko-KI nach AI Act Anhang III.
    Das Interview lehnt solche Ziele ab; die Grenze steht im README.

## 5. Konnektoren: drei Wege

Die Recherche zeigt: die Cloud-Anbieter liefern MCP-Server, die
österreichischen Kernsysteme nicht. Deshalb drei Arten, die in der
Oberfläche gleich aussehen:

| Weg | Wofür | Aktionen kommen aus | Umsetzung |
| --- | --- | --- | --- |
| **Entfernter MCP-Server** | M365 (Work IQ), Business Central online, Google Workspace, HubSpot, Atlassian, Notion, Stripe, Shopify, SAP S/4 über das Integration-Suite-Gateway des Kunden, kommerzielle Server (z. B. für BMD, SAP B1) | `tools/list` des Servers, vom Admin ausgewählt | MCP-Client in PS-05, Spezifikation **2026-07-28**, Streamable HTTP, OAuth 2.1 |
| **Eigener Adapter** | **BMD NTCS**, **SAP Business One**, DATEV, RZL, später weitere ohne MCP-Server | von uns ausgeliefertes, getestetes Aktionspaket | Code in PS-05, je System ein Adapter, wie heute `imap` |
| **REST / OData aus Beschreibung** | jede Software mit HTTP-API (Branchensoftware, Eigenentwicklungen) | OpenAPI- oder OData-Metadaten hochladen, Operationen auswählen | PS-05-Proxy (gibt es) |
| **0815-Modul** (eingebaut) | MOD-01 … MOD-17 | fest: Zusammenfassung, Report-Sichten, Suche, Dokumente, Vorschläge | Modul-API mit Delegation (§ 8) |

### Erste Adapter und Vorlagen

| System | Weg | Lesen | Schreiben (als Vorschlag) |
| --- | --- | --- | --- |
| **Microsoft 365** | Vorlage „Work IQ“ (MCP) **und** Vorlage „Graph“ (PS-05 `microsoft`, OAuth) — welche, entscheidet die Lizenzlage beim Kunden | Mails, Kalender, Dateien, Teams, Personen | Mailentwurf, Termin, Datei ablegen |
| **BMD NTCS** | Adapter: Webservice (SOAP) zum Lesen, soweit lizenziert; Importdatei zum Schreiben — baut auf dem BMD-Export von MOD-04 auf | Offene Posten, Konten, Buchungen | Buchungsimport-Datei (wird nie selbst eingespielt, nur bereitgestellt bzw. nach Freigabe übergeben) |
| **SAP Business One** | Adapter über den **Service Layer** (OData) | Artikel, Bestände, Belege, Geschäftspartner | Entwurfsbelege (Draft-Dokumente in B1) |
| **SAP S/4HANA** | entfernter MCP-Server über das **MCP Gateway der Integration Suite** des Kunden | was der Kunde dort veröffentlicht | dito |
| **Business Central** online | Vorlage MCP | Standard-APIs | Entwürfe |
| **Google Workspace** | Vorlage MCP | Gmail, Drive, Kalender | Entwürfe |
| DATEV | Adapter EXTF/DATEVconnect | später (DATEV Österreich endet 2028) | — |

„Vorlage“ heißt: Adresse, Anmeldeart und eine empfohlene, von uns geprüfte
Aktionsauswahl sind vorausgefüllt. Freigeben muss der Kunde trotzdem.

### Anmeldung: pro Person oder Firmenzugang

- **Pro Person (bevorzugt)** — wo das System OAuth kann (M365, Google,
  HubSpot, Atlassian …): der Konnektor wird einmal freigegeben, jede Person
  verbindet ihr **eigenes** Konto. Der Agent sieht dort genau, was die
  Person sieht; das Zielsystem setzt die Rechte durch.
- **Firmenzugang** — wo es nur einen technischen Benutzer gibt (BMD-
  Webservice, SAP-B1-Service-Layer-Benutzer): dann legt die Freigabe fest,
  **wer** den Konnektor nutzen darf (alle / Gruppen / Personen) und welche
  Aktionen. Das Protokoll nennt trotzdem die Person, für die der Lauf war.

### Kosten und Kontingente

Je Konnektor optional Tageslimit an Aufrufen und Kosten je Aufruf (Work IQ
wird nach Verbrauch abgerechnet, Business Central kündigt Gebühren an,
Google hat 5 000 Anfragen/Tag gratis). Verbrauch abgeleitet aus dem
Aufrufprotokoll.

## 6. Freigabe von Konnektoren

Ablauf, angelehnt an ChatGPT Enterprise und Claude Enterprise (Recherche §5):

```
Anfrage ──► Entwurf ──► Test ──► Freigabe ──► aktiv
 (jede/r,     (manage:    (manage:   (Freigebende/r,   │
  auch aus    Adresse,    Testaufruf  ≠ wer eingerichtet │ Änderung am Server erkannt
  Interview)  Anmeldung,  je Aktion)  hat, s. § 14)      ▼
              Aktionen)                            gesperrt ──► neue Version ──► Freigabe
```

- **Versionen**: jede Freigabe gilt für genau eine Version — Adresse,
  Anmeldeart, ausgewählte Aktionen, je Aktion Name, Beschreibung, Schema,
  `read`/`write`, Personendaten ja/nein. Die Version wird **gehasht und
  festgeschrieben**.
- **Gateway setzt durch** (PS-05, nicht nur das Modul): nur Aktionen der
  aktiven Version passieren. Liefert ein MCP-Server bei `tools/list` eine
  abweichende Definition, wird die Aktion **gesperrt**, der Konnektor
  „Änderung wartet auf Prüfung“, und die Prüfung zeigt den Unterschied.
- **Beschreibung für das Modell**: die freigebende Person sieht den Text,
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
| **veröffentlicht** | alle mit `view` im Modul, im Katalog „Agenten der Firma“ | nein — die Person entscheidet (Entscheidung Fachseite); `manage` kann zurückziehen; optional je Installation „Veröffentlichen braucht Freigabe“ einschaltbar, wie bei Microsoft (§ 14) |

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
  widerrufbar, nur die genannten Module, höchstens `view`, eigene HMAC-
  Domäne `delegation.` (`mac-domains.test.ts`). Vor jeder Aktion wird die
  aktuelle Stufe erneut geprüft.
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
4. **Adapter** `bmd` und `sap-b1` (danach `datev`) nach dem Muster `imap`.
5. **Maschinen-Aufrufer mit Scope je Konnektor** (`connector:<id>`); heute
   darf nur der Admin den Proxy nutzen.
6. **Egress** wie heute: private Adressen nur über `EGRESS_ALLOW_HOSTS` —
   BMD und SAP B1 stehen fast immer im Firmennetz.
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

### Zeitpläne

Einmalig, Cron mit Zeitzone (`CRON_TZ=Europe/Vienna 45 7 * * 1-5`),
manuell, später Ereignis über PS-02. Tick im Modul wie die MOD-11-
Erinnerungen; höchstens ein Lauf je `(Ausführung, geplanter Zeitpunkt)`;
verpasste Termine laufen einmal nach, nicht für jeden Termin. Cron-Parser
selbst geschrieben, Zeitzonen über `Intl`, Sommerzeit getestet.

### Datenschutz und Transparenz

- Aktionen mit Personendaten nur für Agenten auf Modellen mit dem Merkmal
  „darf Personendaten erhalten“ — geprüft im Modul.
- Inhalt von Läufen und Interviews wird nach `RUN_RETENTION_DAYS`
  (Standard 90) gelöscht; wer, wann, Tokens, Kosten bleiben.
- Ein Vorschlag, der an Dritte geht (Mail an Kunden), trägt den Hinweis
  „mit KI erstellt“ und der Text ist vor dem Versand änderbar (AI Act Art. 50).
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

### Registry-Eintrag (Entwurf)

```json
{
  "id": "mod-18-ai-agents", "n": "MOD-18", "slug": "ai-agents",
  "title": "AI Agents", "label": "KI-Agenten", "defaultPort": 3018,
  "services": {
    "required": [],
    "optional": ["ps-01-identity", "ps-02-workflow-engine", "ps-03-notification-hub",
                 "ps-04-ai-platform", "ps-05-integration-hub", "ps-06-file-storage",
                 "ps-07-audit-log", "ps-09-search"]
  },
  "grants": {
    "ps-04-ai-platform": ["chat", "models:read"],
    "ps-05-integration-hub": ["connectors:manage", "connector:*"],
    "ps-01-identity": ["delegation"],
    "ps-03-notification-hub": ["send"],
    "ps-07-audit-log": ["events"]
  },
  "env": { "optional": ["AGENT_TICK_SECONDS", "RUN_RETENTION_DAYS"],
           "secrets": ["ADMIN_PASSWORD", "SESSION_SECRET"] }
}
```

Ohne `AI_URL` läuft MOD-18 mit dem Mock-Modell (entschieden), ohne
`INTEGRATION_URL` nur mit den eingebauten 0815-Konnektoren.

## 12. Oberfläche „KI-Agenten“

- **Agenten** — zwei Reiter: *Meine* und *Agenten der Firma* (Katalog).
  Karte: Ziel in einem Satz, Modell, Zeitplan und nächster Lauf, letzter
  Status, Monatskosten, benutzte Konnektoren als Abzeichen (rot, wenn einer
  gesperrt ist). „Neuer Agent“ → Interview. Im Katalog: „Für mich nutzen“.
- **Konnektoren** — Karte: System, Weg (MCP / Adapter / REST / 0815),
  Zustand (aktiv · Änderung wartet auf Prüfung · Fehler · Entwurf), Version
  und wer sie wann freigegeben hat, Aktionen (davon schreibend), Anmeldung
  (pro Person — „mein Konto verbinden“ — oder Firmenzugang), **welche
  Agenten ihn nutzen**, Verbrauch heute/Monat. Darunter offene Anfragen.
- **Freigaben** (`manage`) — Konnektor-Entwürfe und erkannte Änderungen mit
  Gegenüberstellung alt/neu; *Vorschläge* aus Läufen für alle, die
  freigeben dürfen.
- **Lauf** — Ergebnis, darunter jeder Schritt mit Aktion, Ein- und Ausgabe,
  Tokens und Cent.
- Shell-Zusammenfassung: gesperrte Konnektoren und fehlgeschlagene Läufe
  (`bad`), wartende Freigaben, Vorschläge und Anfragen, Budget > 80 % (`warn`).

## 13. Phasen

| Phase | Inhalt | Grob |
| --- | --- | --- |
| 0 | **PS-04**: Modell-Verbindungen, `openai-compatible`, freigegebene Modelle, Werkzeug-Aufrufe, `response_schema`, kein Mock-Rückfall | 1–1,5 Wo |
| 1 | **MOD-18 Kern**: Agenten privat/veröffentlicht mit eigener Ausführung, Interview mit Probelauf, Zeitpläne, Läufe, Kosten, eingebaute 0815-Konnektoren mit PS-01-Delegation, Übersichten | 3 Wo |
| 2 | **Konnektor-Gateway in PS-05**: Versionen mit Hash, Freigabe-Ablauf, MCP-Client (2026-07-28, OAuth 2.1, CIMD), Anmeldung pro Person; Vorlagen **M365** (Work IQ und Graph), Business Central, Google Workspace | 3 Wo |
| 3 | **Eigene Adapter**: **BMD** (Webservice + Importdatei), **SAP Business One** (Service Layer); REST/OData aus Beschreibung; S/4 über das Kunden-Gateway | 3 Wo |
| 4 | Vorschläge mit Freigabe in den Zielmodulen, Ereignis-Auslöser (PS-02), Push/Badge, DATEV | 2 Wo |
| später | 0815software selbst als MCP-Server (damit Copilot/Claude des Kunden die Module nutzen können); Import aus der öffentlichen MCP Registry als Vorschlagsliste | — |

Phase 2 und 3 brauchen je **einen Testzugang**: einen M365-Tenant
(Business Premium, mit und ohne Copilot), eine BMD-NTCS-Installation mit
Webservice-Lizenz, eine SAP-B1-Instanz mit Service Layer. Ohne sie gibt es
nur Tests gegen aufgezeichnete Antworten — CLAUDE.md Regel 7 verlangt mehr.

## 14. Entscheidungen

| Frage | Entscheidung (Fachseite) |
| --- | --- |
| Modelle | Nur die Firma bestimmt sie (Admin in PS-04). |
| Womit beginnen | Agenten selbst einrichten per Interview, Konnektoren, Übersichten. |
| Ebenen | Agent und Konnektor getrennt, Agent → Konnektor. |
| Oberfläche | „KI-Agenten“ |
| Systeme | Auf möglichst viel vorbereitet; M365, BMD und SAP sind sicher dabei. |
| Konnektoren | Unternehmensweit, Freigabe Pflicht. |
| Agenten | Unternehmensweit veröffentlicht und privat; die Person entscheidet über die Veröffentlichung. |
| Ohne PS-04 | Nur Mock-Modell. |

## 15. Noch offen

1. **Welches SAP?** Business One (eigener Adapter, Phase 3) oder S/4HANA
   (Integration Suite des Kunden, Lizenzfrage mit SAP)? Oder beides?
2. **BMD-Zugang**: Hat der erste Kunde die Webservice-Lizenz? Gibt es einen
   BMD-Partner, über den wir Zugang und Doku bekommen?
3. **M365-Lizenz**: Hat der erste Kunde Copilot-Lizenzen? Davon hängt ab, ob
   Work IQ nutzbar ist oder Graph der Hauptweg wird.
4. **Wer gibt Konnektoren frei?** Empfehlung: jemand mit `manage`, aber
   **nicht dieselbe Person, die ihn eingerichtet hat**, sobald er
   schreibende Aktionen enthält (vier Augen). Bei sehr kleinen Firmen mit
   nur einer Admin-Person abschaltbar.
5. **Veröffentlichen ohne Freigabe** — so entschieden. Soll es trotzdem
   eine Einstellung „Veröffentlichen braucht Freigabe“ geben (Microsoft
   macht es so), standardmäßig aus?
