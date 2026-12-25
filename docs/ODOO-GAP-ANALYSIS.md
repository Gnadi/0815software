# Odoo-Vergleich: Lücken, Erweiterungen, neue Module

*Abgleich der Odoo-Editions-Matrix (https://www.odoo.com/page/editions,
Community vs. Enterprise) mit den 17 Modulen und 12 Platform Services dieses
Repos. Erstfassung Oktober 2026, fortgeschrieben nach PR #36 (Mehrbenutzer),
#37 (E-Rechnung, BMD/DATEV), #39 (Mitte der Wertschöpfungskette) und bis
#51 (Spesen, installierbare Shells). Die Bilanz vom November 2026 steht in
Abschnitt 5.*

## Kurzfassung

- **0815software ist kein ERP, sondern ein Baukasten aus Fachanwendungen.**
  Odoo hat ~45 Apps auf *einer* Datenbank und *einem* ORM. 0815 hat 17 Module
  mit je eigener SQLite-Datei, die über Platform Services und
  Peer-Verträge (Dokument-Transfer, `report_*`-Views, Shell-Contract)
  verbunden sind — und jedes Modul läuft auch allein. Das ist ein bewusster
  Unterschied, kein Mangel, prägt aber jede Lückenbewertung: Was in Odoo
  „ein Feld mehr“ ist, ist hier oft ein Vertrag zwischen zwei Paketen.
- **Erledigt seit der Erstfassung:**
  - **Mehrbenutzer:** Stufe pro Person und Modul (`view`/`edit`/`manage`)
    aus PS-01, in allen Modulen und Shells (`docs/ACCESS-LEVELS.md`).
  - **Die Mitte der Wertschöpfungskette:** Angebot (MOD-13) → Auftrag mit
    Teillieferungen und Lieferscheinen (neu: MOD-17) → Warenausgang (MOD-03)
    → Rechnung je Lieferung (MOD-04).
  - **MOD-04:** E-Rechnung (XRechnung, ZUGFeRD, ebInterface 6.1), Mahnwesen,
    wiederkehrende Rechnungen, Teilgutschriften, BMD-/DATEV-Export.
  - **Eingangsseite:** 3-Way-Match (MOD-06 ↔ MOD-04) und Belegerkennung —
    PS-15 liest Eingangsrechnungen (E-Rechnung exakt, PDF über Labels, Scan
    per Vision-Modell über PS-04), MOD-04 füllt daraus die Eingangsrechnung vor
    und holt Rechnungen über PS-05 aus einem Postfach; erfasst wird von Hand.
  - **Self-Service:** Timer, Erinnerungen und „Mein Bereich“ in MOD-11;
    eigene Kontaktdaten in MOD-05 (Name und Privatadresse mit HR-Freigabe).
  - **Helpdesk:** Anhänge, Textbausteine, Geschäftszeiten-SLA mit Feiertagen
    und Pause während „pending“ (versionierte Richtlinie), Zufriedenheit
    (CSAT) in MOD-12; das echte Support-Postfach über IMAP liest PS-05.
  - **Berichte und Dokumente:** Excel-Export, Parameter, weitere Diagramme
    (MOD-08); Vorschau, Volltext, Freigabelinks, Löschfristen (MOD-09).
  - **Spesen:** Reisen, Kilometergeld und Belege nach österreichischem Recht
    in MOD-11, Auszahlung per Lohn oder SEPA über MOD-04.
  - **Mobil:** MOD-11, MOD-15 Workspace und MOD-16 Mosaik sind installierbare
    Apps; die Shells öffnen offline-fähige Module ohne Verbindung.
- **Größte verbleibende Lücken:**
  - **Projektplanung in der Tiefe:** Gantt, Abhängigkeiten, Kapazitätsblick
    (Board, Meilensteine und Budget sind in MOD-11 umgesetzt).
  - **HR-Grundbedarf:** Recruitment und Dokumente zur Person
    (Self-Service für Kontaktdaten ist in MOD-05, Timer und „Mein Bereich“ in
    MOD-11 umgesetzt).
  - **Lagertiefe:** Lagerplätze, Kommissionierung, Bewertung (Barcode und
    Reservierung sind umgesetzt).
  - **Eingangsseite:** PEPPOL-Empfang/-Versand (3-Way-Match und
    Belegerkennung sind umgesetzt).
- **Sinnvollste neue Module** (Abschnitt 3): Terminbuchung, Formulare/Umfragen, Wissen.
  Spesen sind als Erweiterung von MOD-11 umgesetzt (kein eigenes Modul).
  **Nicht bauen:** Finanzbuchhaltung, Lohnverrechnung, Kasse (RKSV), MRP,
  Website-Builder, VoIP, IoT, Social Marketing.
- **„Open Source + AI“ trägt — für dieses Repo sogar besser als für Odoo**,
  aber aus einem anderen Grund als Odoo behauptet (siehe letzter Abschnitt).

## 1. Abgleich Kategorie für Kategorie

Legende: ✅ vorhanden · 🟡 teilweise · ❌ fehlt · ⛔ bewusst nicht bauen.
„E“ = in Odoo nur Enterprise.

### Finance

| Odoo | 0815 heute | Bewertung |
| --- | --- | --- |
| Invoicing | ✅ MOD-04 (Positionen, USt je Zeile, PDF, Debitorenkonto, E-Rechnung XRechnung/ZUGFeRD/ebInterface, Mahnwesen, Teilgutschriften, BMD/DATEV-Export) | Offen: PEPPOL-Versand, korrigierte Rechnung (Typ 384), Auszahlung von Kundenguthaben |
| Payments | ✅ PS-08 (Mock + Stripe), MOD-07 Checkout | ok |
| Bankabgleich (E) | ✅ PS-12 EBICS, camt.053 → Zuordnung zu offenen Rechnungen | **stärker als Odoo Community**, real-bank-ungetestet |
| SEPA-Zahlungen | ✅ MOD-04 pain.001, Finanzamtszahlung, EACT | DACH-Vorsprung |
| Hauptbuch, Analytik, Budgets, Konsolidierung (E) | ❌ | ⛔ Volle FiBu nicht bauen — Steuerberater nutzt BMD/DATEV. Stattdessen **Export** (siehe 2.) |
| Vendor-Bill-OCR (E) | ✅ PS-15 `/api/read/invoice` (XRechnung/ZUGFeRD/UBL/ebInterface exakt, PDF-Textlayer über Labels, Scans per Vision-Modell nur wenn vom Admin freigegeben) → MOD-04 *Read from document* (Kreditor per IBAN, Duplikat per Datei-Hash, Positionen samt Lieferanten-Artikelnummer übernommen) und **3-Way-Match auf Positionsebene** (Artikelnummer ↔ SKU der Bestellposition, Menge gegen Eingang und Bestellung, Preis gegen Bestellpreis) | Spesen lesen Belege bewusst **ohne** Modell: RKSV-QR-Code am Handy, sonst Eingabe (siehe Expenses) |
| Expenses (E: OCR) | ✅ MOD-11 (Reisen mit Taggeld nach § 26 Z 4 EStG — Zwölftel, 24 h oder Kalendertag, Essenskürzung, Auslandsreisesätze für 173 Länder/Orte mit Grenzübertritt —, Kilometergeld nach § 10 RGV, Belege per **RKSV-QR-Code** im Browser gelesen und am Server neu geprüft, jeder Kassenbeleg nur einmal; versionierte Sätze, Abrechnung mit Freigabe nie durch sich selbst, Auszahlung per Lohnexport oder SEPA über MOD-04; installierbare **PWA** mit Offline-Erfassung) | Offen: andere Länder (DE), Fremdwährung, Vorschüsse, „Mittelpunkt der Tätigkeit“, Kreditkartenabgleich |
| Documents (E) | ✅ MOD-09 (Matters, Versionen, Vorschau PDF/Bild/Text, Volltextsuche im eigenen Index — PDF-Textebene, Office, OpenDocument —, Freigabelinks mit Ablauf/Passwort/Download-Limit, Löschfristen AT/DE mit Legal Hold und manueller Vernichtung; PS-09 optional für modulübergreifende Suche) | Offen: OCR für Scans, Upload-Links für Externe |
| Spreadsheet/BI (E) | ✅ MOD-08 (SQL-Reports mit Parametern und relativen Daten, Pivot, SVG-Charts Balken/Linie/Fläche/Kreis mit mehreren Reihen, XLSX-Export inkl. Pivot-Blatt — gegen ECMA-376 validiert, geplant und manuell) | ⛔ kein Spreadsheet nachbauen. Offen: Mehrfachauswahl-Parameter, Versand per Mail |
| Sign (E) | 🟡 MOD-13 Annahme per signiertem Link | 🔜 einfache E-Signatur als Platform Service; qualifiziert (ID Austria) über PS-05 |
| ESG (E) | ❌ | ⛔ |

### Sales

| Odoo | 0815 heute | Bewertung |
| --- | --- | --- |
| CRM | ✅ MOD-10 (Pipeline, Aktivitäten, Übergabe an MOD-13, mehrere Nutzer mit Stufen) | Web-Lead-Formular, CSV-Import fehlen; Philosophie „no AI“ ist ein Verkaufsargument, beibehalten |
| Sales (Angebot → Auftrag) | ✅ MOD-13 Angebote → MOD-17 Auftrag/Lieferschein → MOD-04 Rechnung | Teillieferung, Reservierung bei Auftragsbestätigung, Warenausgang in MOD-03 und Rechnung je Lieferung umgesetzt |
| Point of Sale | ❌ | ⛔ in AT RKSV-pflichtig (Signatureinheit, DEP, FinanzOnline) — Haftungsrisiko ohne Lizenzertrag |
| Subscriptions (E) | 🟡 MOD-04 wiederkehrende Rechnungen (Vorlagen → Entwürfe je Periode) | ✅ als Erweiterung von MOD-04 umgesetzt; nutzungsbasierte Abrechnung und Proration bleiben offen |
| Rental (E) | ❌ | ⛔ Nische; über Terminbuchung + MOD-03 abbildbar |
| Amazon-Connector (E) | ❌ | ⛔ PS-05 ist der Haken, Auftragsarbeit |

### Websites

| Odoo | 0815 heute | Bewertung |
| --- | --- | --- |
| Website Builder, Blog, Forum | ❌ (Marketing-Site ist Astro) | ⛔ Astro/Headless-CMS sind besser; Kunden-Website ist Auftragsarbeit |
| eCommerce | ✅ MOD-07 | Varianten, Gutscheine, Versandregeln, MOD-03-Bestandskopplung prüfen |
| Live Chat | ❌ | 🟡 optional als Intake-Kanal von MOD-12 (Postfach über PS-05 und Webformular gibt es) |
| eLearning | ❌ | ⛔ (Moodle/ILIAS existieren, Open Source) |

### Supply Chain

| Odoo | 0815 heute | Bewertung |
| --- | --- | --- |
| Inventory | ✅ MOD-03 (Ledger, Lager, PO-Wareneingang, Inventur, Warenausgang je Lieferschein, Reservierung je Auftrag aus MOD-17) | Lagerplätze, Kommissionierung, Bewertung (gleitender Ø), mehrere Ausgangslager je Auftrag fehlen |
| Barcode (E) | ✅ MOD-03: GTIN mit Prüfziffer, Scan per Handscanner oder Kamera (BarcodeDetector), Etiketten EAN/UPC bzw. Code 128 — gegen python-barcode geprüft | Etikettendrucker-Sprachen (ZPL), GS1-128 mit AIs offen |
| Purchase | ✅ MOD-06 (RFQ, PO, Freigabestufen, Wareneingang mit Lagerzugang in MOD-03, 3-Way-Match mit Zahlungssperre in MOD-04 — auf Betrag und je Position, ERP-CSV) | Lieferanten-Mail via PS-03; Bestellabweichung über die Toleranz hinaus automatisch an den Lieferanten melden |
| Manufacturing/MRP, PLM, Quality (E) | ❌ | ⛔ eigener Markt; höchstens ein schlankes Stücklisten-/Fertigungsauftragsmodul auf Anfrage |
| Maintenance | ❌ | 🟡 **neues kleines Modul „Anlagen & Wartung“** (Geräte, Intervalle, Prüfprotokolle) — passt zum Ethos (Fälligkeit abgeleitet, nie gespeichert) |

### Human Resources

| Odoo | 0815 heute | Bewertung |
| --- | --- | --- |
| Employees | ✅ MOD-05 (Verzeichnis, Org-Baum, Onboarding-Liste, Self-Service: Kontaktdaten und Notfallkontakt selbst, Name/Privatadresse mit HR-Freigabe, private Daten nur für Person und HR, Austritt mit letztem Arbeitstag, der auch in MOD-11 gilt) | Offen: Dokumente zur Person (PS-06), Bankdaten/Lohnstammdaten bewusst nicht |
| Time Off | ✅ MOD-11 (Urlaub, Krankenstand, Sonderurlaub; Freigabe, Resturlaub abgeleitet, Feiertage AT/DE, Teamkalender) | Kein eigenes Modul: Abwesenheiten gehören zur Zeiterfassung. Zeitausgleich wird vom Gleitzeitkonto abgezogen. Offen: Verfall von Resturlaub |
| Recruitment | ❌ | 🟡 neues Modul, mittlere Priorität (DSGVO-Löschfristen für Bewerbungen sind der Kern) |
| Appraisals, Referrals (E) | ❌ | ⛔ |
| Fleet | ❌ | 🟡 im Modul „Anlagen & Wartung“ mit abdecken (Fahrzeug = Anlage) |
| Payroll (E) | ❌ | ⛔ niemals — Lohnverrechnung AT/DE ist Haftung; MOD-11 exportiert bereits |

### Marketing

| Odoo | 0815 heute | Bewertung |
| --- | --- | --- |
| Email Marketing | ❌ (PS-03 kann zustellen) | 🟡 neues Modul „Newsletter“ mit Double-Opt-in und Abmeldelink — rechtlich der eigentliche Wert |
| SMS Marketing | ❌ (PS-03 kann SMS) | Teil des Newsletter-Moduls |
| Marketing Automation (E) | ❌ (PS-02 kann Abläufe) | ⛔ als Modul; PS-02-Vorlagen reichen |
| Events | ❌ | 🟡 über Terminbuchung + Formulare abdecken |
| Surveys | ❌ | 🔜 **neues Modul „Formulare & Umfragen“** — Lead-Formular für MOD-10, Antrag für MOD-14; die einfache CSAT-Bewertung hat MOD-12 schon selbst |
| Social Marketing (E) | ❌ | ⛔ |

### Services

| Odoo | 0815 heute | Bewertung |
| --- | --- | --- |
| Project | ✅ MOD-11 (Board, Meilensteine, Zuständige, Fälligkeiten, Schätzung vs. gebuchte Zeit, Stundenbudget, „Meine Aufgaben“; Angebot → Projekt aus MOD-13) | Kein eigenes Modul: die Projekte lagen schon in MOD-11. Offen: Gantt/Abhängigkeiten, Kapazitätsblick gegen die Arbeitszeitmodelle |
| Timesheet (Timer, Erinnerung, Freigabe) | ✅ MOD-11 (Tageserfassung, Timer am Server mit Kappung an Mitternacht und Tageshöchstzeit, Erinnerungen über PS-03 für nicht eingereichte Woche und vergessenen Timer, „Mein Bereich“, Wochenfreigabe, „nur eigene Zeiten“, Gleitzeitkonto mit Soll aus datierten Arbeitszeitmodellen, Überstunden über der Obergrenze, Auszahlung, Monats-CSV für die Lohnverrechnung) | Offen: Stempeluhr (Kommen/Gehen), Pausenabzug |
| Helpdesk (E) | ✅ MOD-12 (Queue, Workflow, abgeleitete SLA in Geschäftszeiten mit Feiertagen und Pause bei „pending“, versionierte Richtlinie, Anhänge mit Kopie in PS-06, Textbausteine, CSAT, Antworten per E-Mail, Support-Postfach über PS-05/IMAP) | Offen: Tickets zusammenführen, Teams/Warteschlangen mit eigener SLA, Wissensdatenbank (MOD-23) |
| Planning (E) | ❌ | 🟡 als Kapazitätsblick in MOD-11 (Zuständige × Arbeitszeitmodelle), nicht separat |
| Appointments (E) | ❌ | 🔜 **neues Modul „Terminbuchung“** — für KMU (Arzt, Handwerk, Beratung) einer der greifbarsten Nutzen |
| Field Service (E) | ❌ | 🟡 später: Projekte + Terminbuchung + Mobile-Ansicht |

### Productivity

| Odoo | 0815 heute | Bewertung |
| --- | --- | --- |
| Discuss | ❌ | ⛔ Matrix/Mattermost; PS-03 hat Slack/Teams |
| Approvals (E) | 🟡 MOD-06 (Freigabestufen), PS-02 | 🟡 generische Freigaben als Workspace-Aktion (MOD-15) auf PS-02 statt eigenem Modul |
| To-Do | 🟡 MOD-11 „Meine Aufgaben“ (projektgebunden) | Persönliche Aufgaben ohne Projekt: offen |
| Calendar | ❌ | 🟡 CalDAV/iCal-Feeds aus Terminbuchung, Abwesenheiten, MOD-14-Fristen |
| VoIP, IoT (E) | ❌ | ⛔ |
| Knowledge (E) | ❌ | 🟡 **neues Modul „Wissen“** (Markdown-Wiki, Versionen, PS-09-Suche, PS-04-RAG) — liefert auch die Wissensdatenbank für MOD-12 |

### Customization / Plattform

| Odoo | 0815 heute | Bewertung |
| --- | --- | --- |
| Studio (E) | 🟡 MOD-02 (config-getriebenes CRUD) | Benutzerdefinierte Felder fehlen in allen Fachmodulen — als **Konvention** (`custom_fields`-JSON + Schema in Config) einführen |
| Mobile Apps (E) | ✅ **alle 17 Module** als installierbare Web-Apps (PWA) und am Handy bedienbar — gemeinsame Mobile-Schicht, jede Ansicht automatisch bei 360/390/1280 px geprüft ([MOBILE-PLAN](./MOBILE-PLAN.md)); MOD-11 mit Offline-Erfassung; MOD-15/16 als App, in der die Module leben. **Push-Benachrichtigungen** (Web Push, RFC 8291/8292) mit Morgen-Briefing und Tagesabschluss, Ruhezeiten, Sperrbildschirm-Schutz, und **App-Badge** „wartet auf dich“ aus allen Modulen ([NOTIFICATIONS-PLAN](./NOTIFICATIONS-PLAN.md)). **Zwei-Faktor-Anmeldung** (TOTP), auf Wunsch Pflicht je Firma, mit Sicherheitsmeldungen | Keine nativen Apps, bewusst. Offen: auf echten iPhones/Android-Geräten abnehmen; Deep Links in einzelne Datensätze |
| Versions-Upgrades (E) | ✅ strukturell: kein Upgrade-Zwang, AGPL | Vorteil — aber Forks driften; Migrationsskripte pro Modul fehlen |
| Hosting / Odoo.sh | ✅ `deploy/` (Compose, Caddy, provision, smoke, backup) | gut; Staging-Branches à la Odoo.sh fehlen |

## 2. Erweiterungen bestehender Module (priorisiert)

Reihenfolge nach Nutzen ÷ Aufwand. Alles bleibt opt-in, wie im Repo üblich.

1. ✅ **Mehrbenutzer & Rollen über PS-01 in allen Fachmodulen** (PR #36):
   `module:<slug>:view|edit|manage` aus PS-01, eine Richtlinie je Modul
   (`server/access.ts`), Oberflächen blenden nach Stufe aus, Shells reichen
   die Stufe weiter; der lokale Admin bleibt der Standalone-Modus.
2. ✅ **MOD-04: E-Rechnung.** XRechnung/ZUGFeRD (DE, PR #37) und
   ebInterface 6.1 (AT, Bund), jeweils gegen das offizielle Schema geprüft
   (`docs/E-RECHNUNG.md`). Eingangsrechnungen lesen: ✅ über PS-15 (UBL, CII,
   ebInterface). Offen: UBL/PEPPOL-Versand.
3. ✅ **MOD-04: Wiederkehrende Rechnungen** (= Odoo Subscriptions light:
   Vorlage → höchstens ein Entwurf je Periode). ✅ **Teilgutschriften** als
   eigener Beleg (`-GS<n>`, je Steuersatz gedeckelt, als 381 / CreditMemo).
   ✅ **Mahnwesen** umgesetzt (Stufen abgeleitet, Mahnungen
   unveränderlich gespeichert, Versand über PS-03).
4. ✅ **MOD-04: Buchhaltungsexport** BMD (AT) und DATEV-Buchungsstapel (DE)
   (PR #37). Offen: Belegverknüpfung zu PS-06.
5. ✅ **Auftrag/Lieferschein** als eigenes Modul **MOD-17 Orders & Delivery
   Notes**: angenommenes Angebot → Auftragsbestätigung, Teillieferungen mit
   Lieferscheinen (nie über den Auftrag hinaus), jeder Lieferschein einzeln in
   MOD-04 verrechnet (Transfer-Art `delivery`), Warenausgang je Lieferschein
   in MOD-03, Reservierung bei Auftragsbestätigung.
6. 🟡 **MOD-03:** ✅ Barcode und Etiketten, ✅ Reservierungen. Offen:
   Lagerplätze, Kommissionierung, Bewertung.
7. ✅ **MOD-11: Timer + Mitarbeiter-Self-Service** — Timer, Erinnerungen und
   „Mein Bereich“ in MOD-11; Self-Service für die eigenen Stammdaten in MOD-05
   (dort gehören sie hin: es ist das Verzeichnis, nicht die Zeiterfassung).
8. ✅ **MOD-12: Anhänge, Textbausteine, Geschäftszeiten, CSAT, IMAP-Brücke**
   — Anhänge in MOD-12 (Kopie in PS-06), SLA-Richtlinie versioniert in der
   Oberfläche, IMAP-Client und MIME-Parser in PS-05 (Passwort verschlüsselt,
   auch für andere Module nutzbar), MOD-12 holt die Post als Maschine ab.
9. ✅ **MOD-06: 3-Way-Match** Bestellung ↔ Wareneingang (in MOD-06, Lagerzugang
   in MOD-03) ↔ Eingangsrechnung (MOD-04 Bills, Zahlungssperre mit Freigabe).
10. ✅ **PS-15: Dokumentlesen** (Rechnung/Beleg → strukturierte Felder),
    deterministisch ohne Modell als Standard (E-Rechnung exakt, PDF-Textlayer
    über Labels); ein Scan nur mit Vision-Modell, sonst eine ehrliche
    Ablehnung statt Platzhalterwerten. Konsument: MOD-04 Bills; offen: MOD-09.
    (Spesen lesen Belege bewusst ohne Modell — RKSV-QR-Code.)
11. ✅ **MOD-08: XLSX-Export, Parameter, weitere Charttypen.** XLSX ohne
    Bibliothek (gegen die ECMA-376-Schemas geprüft), Ergebnis und Pivot als
    zwei Blätter, geplante Exporte wahlweise als XLSX; Parameter `:name`
    von SQLite gebunden, mit relativen Daten (z. B. „Anfang letzter Monat“)
    in der Zeitzone aus den Einstellungen, gespeichert an Zeitplan und
    Diagramm; Kreis/Donut, Fläche, gruppierte/gestapelte Balken, mehrere
    Linien mit Legende.
12. ✅ **MOD-09: Vorschau, Volltext, Freigabelinks, Löschfristen.** Volltext
    im eigenen FTS5-Index (das Modul sucht ohne PS-09; PS-09 bekommt Text und
    Akte für die Suche über Module hinweg), Text aus PDF (inkl. ToUnicode),
    DOCX/XLSX/PPTX und OpenDocument ohne Bibliothek; Vorschau nur für sichere
    Typen, aus den Bytes bestimmt; Freigabelinks — wer sie erstellen darf,
    stellt der Admin ein; Aufbewahrungsklassen mit Rechtsgrundlage (BAO § 132,
    UGB § 212, HGB § 257, AO § 147), Legal Hold, Vernichtung nur von Hand.
    Nebenbei geschlossen: `GET /api/search` gab PS-09-Treffer aus fremden
    Akten ungefiltert weiter.

### Empfohlene Reihenfolge ab hier

1. ✅ **MOD-03 Barcode + Reservierung** (umgesetzt).
2. ✅ **Abwesenheiten in MOD-11** (umgesetzt — kein eigenes Modul, sie gehören
   zur Zeiterfassung).
3. ✅ **Projekte & Aufgaben in MOD-11** (umgesetzt — die Projekte und Aufgaben
   lagen schon dort; Board, Meilensteine, Zuständige, Schätzungen, Budget).
4. ✅ **3-Way-Match** (umgesetzt — Wareneingang in MOD-06, Prüfung in MOD-06,
   Zahlungssperre in MOD-04).
5. ✅ **PS-15 Dokumentlesen** (umgesetzt — ein eigener Dienst, kein
   Modul; Modelle nur über PS-04; erster Konsument MOD-04 Bills, die Rechnung wird eingelesen statt
   abgetippt).
6. ✅ **MOD-11 Timer/„Mein Bereich“ + MOD-05 Self-Service** (umgesetzt).
7. ✅ **MOD-12 Helpdesk-Ausbau + PS-05 Postfach** (umgesetzt).
8. ✅ **MOD-08 XLSX/Parameter/Charttypen** (umgesetzt).
9. ✅ **MOD-09 Vorschau/Volltext/Freigabelinks/Löschfristen** (umgesetzt).
10. Damit ist Abschnitt 2 abgeschlossen; als Nächstes die neuen Module aus
    Abschnitt 3.
11. ✅ **Spesen & Reisekosten** — als Erweiterung von MOD-11 statt MOD-21
    (dieselben Personen, Projekte und dieselbe Freigabe wie Zeit und
    Abwesenheit); Auszahlung über MOD-04; MOD-11 als installierbare PWA.

## 3. Neue Module (Vorschlag)

| # | Modul | Odoo-Pendant | Warum | Grobe Größe | Platform Services |
| --- | --- | --- | --- | --- | --- |
| MOD-20 | **Terminbuchung** | Appointments | Öffentliche Buchungsseite, Ressourcen, iCal; kein Doppelbuchen als bewiesene Invariante | 3–4 Wo | 03, 08 (Anzahlung) |
| ~~MOD-21~~ | ✅ **Spesen & Reisekosten** | Expenses | **Umgesetzt in MOD-11** statt als eigenes Modul: Reisen, Kilometergeld, Belege per RKSV-QR-Code, Freigabe, Auszahlung per Lohnexport oder MOD-04 SEPA, PWA mit Offline-Erfassung | — | 03, 07 |
| MOD-22 | **Formulare & Umfragen** | Surveys, Web-Lead-Formulare | Ein Baustein, viele Konsumenten (MOD-10, MOD-12, MOD-14) | 2–3 Wo | 03, 02 |
| MOD-23 | **Wissen** | Knowledge | Wiki + KB für MOD-12, RAG über PS-04 — und ein ehrlicher, abschaltbarer KI-Einsatz | 2–3 Wo | 04, 06, 09 |
| später | Anlagen & Wartung (inkl. Fuhrpark) | Maintenance, Fleet | Prüffristen abgeleitet, Prüfprotokolle | 2–3 Wo | 02, 03, 06 |
| später | Newsletter | Email/SMS Marketing | Double-Opt-in-Nachweis als Kern | 2–3 Wo | 03 |
| später | Recruiting | Recruitment | Löschfristen als Kern | 3 Wo | 06, 03 |

Neuer Platform Service, falls MOD-13/HR ihn brauchen: **Signatur**
(einfache elektronische Signatur mit Hash-Kette über PS-07; qualifizierte
Signatur per ID Austria/Handy-Signatur als Adapter).

**Bewusst nicht bauen:** Finanzbuchhaltung, Lohnverrechnung, Kasse/RKSV,
MRP/PLM/Qualität, Website-Builder/Blog/Forum, eLearning, Discuss, VoIP, IoT,
Social Marketing, ESG, Spreadsheet. Entweder regulatorische Haftung ohne
Lizenzertrag, oder es gibt etablierte Open-Source-Lösungen, die man über
PS-05 anbindet statt nachbaut.

## 4. „Open Source + AI = ❤️“ — realistisch und sinnvoll?

### Was Odoo behauptet

„Nutze Odoo.sh, um maßgeschneiderte Module zu entwickeln oder zu
vibe-coden. Weil wir Open Source sind, sind LLMs schon auf unserem
Quellcode trainiert.“

### Was daran stimmt

- LLMs kennen das Odoo-ORM, `models.Model`, XML-Views und Manifeste gut —
  es gibt 15+ Jahre öffentlichen Code und tausende OCA-Module.
- Für **kleine Anpassungen** (ein Feld, ein Bericht, eine Automatik) ist
  Vibe-Coding in Odoo tatsächlich schnell.

### Wo es hinkt

- **Trainingsdaten sind ein Durchschnitt über Versionen.** Odoo bricht APIs
  jährlich (z. B. `attrs`→direkte Ausdrücke in 17, `tree`→`list` in 18).
  Modelle mischen Versionen; generierter Code läuft oft nicht auf der
  aktuellen.
- **Enterprise ist nicht Open Source.** Studio, Accounting-Erweiterungen,
  Helpdesk, Sign usw. stehen unter der proprietären Enterprise-Lizenz; genau
  dort liegen die Module, die man anpassen will. Das Marketing vermischt die
  Community-Codebasis mit dem Produkt, das verkauft wird.
- **Jedes vibe-gecodete Modul ist Upgrade-Schuld.** Odoos Geschäftsmodell
  lebt von jährlichen Versionen; ein Custom-Modul muss jedes Mal mitmigriert
  werden. Billig gebaut heißt nicht billig betrieben.
- **Odoo.sh ist ein kostenpflichtiges Hosting-Produkt.** Der Satz ist
  primär ein Vertriebsargument für Odoo.sh.

### Was das für 0815software heißt

Für dieses Repo gilt das Argument **in abgewandelter Form stärker als für
Odoo** — nicht weil LLMs den Code kennen (sie kennen ihn nicht), sondern
weil agentische Coding-Tools den Code zur Laufzeit lesen und das Repo dafür
ungewöhnlich gut gebaut ist:

- **Kleine, abgeschlossene Pakete** (3–17 kLOC pro Modul) passen in ein
  Kontextfenster — Odoo-Core mit Abhängigkeiten nicht.
- **Explizite Invarianten mit Tests** („Summen abgeleitet, nie gespeichert“,
  „Org-Baum azyklisch“, „Zahlungsdatei höchstens einmal“) sind genau das
  Geländer, das KI-generierten Code von plausibel-falsch zu prüfbar-richtig
  macht.
- **Maschinenlesbare Verträge** (`registry.json` mit Drift-Test,
  Shell-Contract, Reporting-Contract, `openapi.yaml`) erlauben einem Agenten,
  ein neues Modul zu erzeugen, das der Build selbst auf Konformität prüft.
- **Das Repo selbst ist der Beweis**: ~170 kLOC TypeScript mit ~270
  Testdateien in rund sechs Monaten — das ist ohne starke KI-Unterstützung
  für ein kleines Team kaum erreichbar.

**Urteil:** realistisch und sinnvoll — als **Lieferbeschleuniger für
standardisierte Module**, nicht als „Kunde vibe-coded sein ERP selbst“.

Wo es scheitert, ist dasselbe wie bei Odoo: **Domänenrecht** (E-Rechnung,
RKSV, Lohn, Steuer, EBICS gegen echte Banken). KI schreibt dort sehr
überzeugenden falschen Code. Gegenmittel: offizielle Schemas und
Prüfvektoren in den Tests (wie bei pain.001/PS-12 schon praktiziert) und ein
Mensch, der haftet — das ist ohnehin das Geschäftsmodell.

### Konkrete Schritte, um das Argument einzulösen

1. ✅ **`CLAUDE.md` im Root** (umgesetzt): Architekturregeln,
   Modul-Idiom, „Adding a module“, Testbefehle, die Invarianten-Philosophie.
2. ✅ **Modul-Vorlage/Generator** (`scripts/new-module.mjs`, umgesetzt): Paketgerüst mit
   Auth, `summary.ts`, `platform.ts`, Shell-Contract, Registry-Eintrag und
   Copy-Block — damit KI-Erzeugtes vom ersten Commit an konform ist.
3. **Eine Spezifikation pro Modul vor dem Code** (Invarianten, Out-of-scope,
   Datenmodell — die README-Struktur gibt es schon), als Prompt-Vorlage.
4. ✅ **Mehrbenutzer-Fundament zuerst** (Abschnitt 2, Punkt 1; umgesetzt,
   `docs/ACCESS-LEVELS.md`) — sonst vervielfältigt KI das Single-Admin-Muster
   in jedes neue Modul. Inzwischen auch umgesetzt: Stufen pro Zielmodul in den
   Shells (MOD-15/16), Oberflächen blenden nach Stufe aus, „nur eigene Zeiten“
   in MOD-11, Typcheck in der CI.
5. **Positionierung:** nicht „Odoo-Klon“, sondern „die DACH-Pflichtteile, die
   Odoo Community fehlen (EBICS, SEPA, E-Rechnung, Finanzamtszahlung),
   AGPL-lizenziert, ohne Upgrade-Zwang, mit beweisbaren Invarianten“.
   Gegen Odoos 45 Apps gewinnt man nicht über die Breite.

## 5. Bilanz November 2026

*Stand nach PR #51. Die Odoo-Seite beruht auf der Editionsmatrix und
allgemein bekanntem Funktionsumfang, nicht auf einer neuen Recherche;
Aussagen zu Odoo-Lokalisierungen (österreichisches Taggeld, EBICS) vor einer
Veröffentlichung prüfen.*

### Urteil

0815software ist kein Odoo-Klon und soll keiner werden: ein Baukasten aus
17 eigenständigen Fachmodulen und 12 Platform Services, zusammengeführt von
zwei installierbaren Shells. Im Zielmarkt — DACH-KMU, Kernprozesse vom
Angebot bis zur Zahlung, Zeit, Projekte, HR-Basis, Service — sind die
wichtigsten Lücken geschlossen, und in der Rechtskonformität für Österreich
und Deutschland ist das Repo an mehreren Stellen tiefer als Odoo Community.
Schwächer bleibt es in Breite, Ökosystem, Anpassung ohne Code und
Praxisbewährung.

### Abdeckung

Von rund 40 Odoo-Apps im eigenen Zielumfang (etwa 15 weitere bewusst nicht,
siehe Abschnitt 3):

| Stand | Anzahl | Anteil |
| --- | --- | --- |
| ✅ abgedeckt | ~22 | ~55 % |
| 🟡 teilweise | ~6 | ~15 % |
| ❌ offen, geplant | ~11 | ~30 % |

Gut zwei Drittel des Zielumfangs sind ganz oder teilweise abgedeckt — und es
sind die Teile mit dem meisten Geschäftswert: Geldfluss, Lieferkette, Zeit,
Service. Größe: rund 160.000 Zeilen TypeScript und 75.000 Zeilen Tests in
371 Testdateien.

### Wie das Repo im Vergleich dasteht

| Dimension | 0815software | Odoo | Wertung |
| --- | --- | --- | --- |
| Breite | 17 Module, 12 Services | ~45 Apps, tausende OCA-Module, App-Store | Odoo klar vorne |
| Tiefe im DACH-Recht | ebInterface, EBICS, BMD/DATEV, Löschfristen, RKSV-QR, Taggeld AT — gegen offizielle Schemas und Quellen getestet | Lokalisierungen, vieles in Enterprise oder über Partner | 0815 vorne |
| Korrektheit | Invarianten ausdrücklich getestet (Summen abgeleitet, Zahlungsdatei nur einmal, nie die eigene Freigabe) | breit, weniger als Invarianten belegt | 0815 vorne, aber weniger im Echtbetrieb bewährt |
| Betrieb, Unabhängigkeit | jedes Modul läuft allein, AGPL, kein Upgrade-Zwang | eine Datenbank, jährliche Versionen mit Migration | 0815 vorne für klein startende Kunden |
| Integration, Bedienung | Verträge zwischen Modulen, zwei Shells | ein Datenmodell, eine Suche, Chatter überall | Odoo vorne — bei uns sind Nahtstellen spürbar |
| Anpassung ohne Code | MOD-02, Generator, sonst Code | Studio | Odoo vorne |
| Anpassung mit Code und KI | kleine Pakete, Regeln, Drift-Tests | großer, versionsbrüchiger Kern | 0815 vorne |
| Kosten | AGPL, selbst betrieben; Geld für Einführung und Betrieb | Enterprise pro Nutzer und Monat | 0815 vorne |
| Mobil | installierbare Web-Apps, offline erfassen | native Apps | Odoo leicht vorne |
| Ökosystem, Vertrauen | klein, keine Referenzkunden im Echtbetrieb | Partner, Community, Marke | Odoo klar vorne |

### Stärken

- Rechtskonformität für AT/DE als Kern statt als Zusatz, geprüft gegen
  offizielle Schemas und Quellen.
- Klein anfangen ohne Lock-in: ein Modul allein betreiben, später ausbauen;
  kein Upgrade-Zwang, keine Lizenzkosten pro Nutzer.
- Datensparsam: Belege gehen an kein Modell, Werte werden abgeleitet statt
  gespeichert, Abmelden hinterlässt nichts auf dem Gerät.
- Eine gute Grundlage für KI-gestützte Entwicklung (Abschnitt 4).
- Export an den Steuerberater statt eigener Finanzbuchhaltung — für KMU in
  AT/DE realistischer.

### Schwächen

- Nicht praxiserprobt: EBICS nie gegen eine echte Bank, iOS ungetestet,
  keine Last- oder Langzeiterfahrung, keine Pilotkunden.
- Nahtstellen zwischen Modulen: keine durchgehende Suche über alles, kein
  gemeinsamer Kommunikationsverlauf, Stammdaten ohne PS-11 je Modul.
- Eigene Felder ohne Programmierung fehlen — der häufigste Grund für Odoo
  Studio.
- Lagertiefe (Lagerplätze, Kommissionierung, Bewertung) und PEPPOL fehlen.
- Kein Ökosystem: jede Anbindung ist Eigenleistung.

### Potenzial — Reihenfolge ab hier

1. **Pilotbetrieb** bei ein bis zwei echten KMU (z. B. Dienstleister mit
   Zeit, Spesen und Rechnung) und EBICS gegen eine echte Bank — bringt mehr
   Glaubwürdigkeit als jedes weitere Feature.
2. **Eigene Felder als Konvention** in allen Modulen (`custom_fields` mit
   Schema in der Konfiguration) — schließt die Studio-Lücke, ohne Studio
   nachzubauen.
3. **Terminbuchung** und **Formulare & Umfragen** (Abschnitt 3) — die zwei
   neuen Module mit dem größten Nutzen pro Aufwand.
4. **PEPPOL** in MOD-04 und **Lagerplätze/Kommissionierung** in MOD-03 —
   öffnet Handel und den deutschen Pflichtmarkt.
5. **Stempeluhr mit Pausenregeln** in MOD-11 — zusammen mit den Spesen ein
   starkes Argument in Österreich.

**Positionierung:** nicht über die Breite gegen Odoo antreten, sondern
„rechtssichere Kernprozesse für DACH-KMU, modular, ohne Lizenzkosten und ohne
Lock-in“. Dort ist das Repo heute konkurrenzfähig; bei Breite und Ökosystem
bleibt Odoo auf absehbare Zeit vorne.
