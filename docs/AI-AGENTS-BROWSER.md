# KI-Agenten — ein Browser, den der Agent bedient und den man sieht

Status: **Stufe 1 (Web lesen ohne Browser) gebaut** — Konnektor „Web“ in
PS-05 (`server/web.ts`) mit Brave Search, `web_read`, Regel „alle
öffentlichen“/„Liste“ in der freigegebenen Fassung und Regel 3 bei
Firmendaten; **Stufe 2 (sichtbarer Browser) gebaut**: Dienst PS-13 mit
Chromium und Playwright MCP, eigene DevTools-Verbindung für Navigationssperre
(jedes Dokument gegen die Regel, jede andere Anfrage nie an interne
Adressen), Live-Bild und Eingaben der Person; Konnektor „Browser“ in PS-05
mit Login-Liste; in MOD-18 wartet der Lauf auf seine Person (sofortige
Benachrichtigung), der Bildschirm „Browser“ mit Übernehmen, Ja/Nein,
Pausieren, Stoppen; gemerkte Anmeldungen (Cookies, verschlüsselt in PS-05,
höchstens 30 Tage, „Meine KI-Apps → Gespeicherte Anmeldungen“);
Bereitstellung mit eigenen Ressourcengrenzen. Sind alle Browser belegt,
wartet der Lauf auf einen freien (höchstens 30 Minuten) und sagt danach im
Bericht, dass keiner frei wurde — der Agent sucht keinen Umweg. Selbst
bestätigte Anmelde-Websites sieht der Admin unter „Konnektoren“ und kann
sie sperren (die Bestätigungen fallen weg, niemand kann sie neu bestätigen). Wird
jemand in PS-01 deaktiviert oder gelöscht, löscht PS-05 sofort alle für ihn
gemerkten Anmeldungen (Ereignis `identity.person_left` über PS-02 an MOD-18). Antwortet
30 Minuten niemand, **pausiert** der Lauf: der Browser bleibt offen, der Lauf
geht weiter, sobald die Person zurückgibt oder „Fortsetzen“ drückt — ist der
Browser bis dahin zu, startet er neu. **Downloads** nach dem Ja der Person
hängen am Bericht: nur PDF, PNG, JPEG, CSV, Text, XML ohne DTD und
DOCX/XLSX/PPTX ohne Makros (an den ersten Bytes erkannt, in PS-13 und in
MOD-18 noch einmal geprüft), höchstens 10 MB je Datei, 5 Dateien und 25 MB
je Lauf; ausgeliefert nur als Download, nie im Browser geöffnet; sie gehen
mit dem Bericht. **Uploads aus 0815**: die Person legt Dateien als
„Unterlagen“ zum Agenten (dieselben Dateiarten, höchstens 5 × 10 MB); der
Agent sieht nur die Namen, und jedes Hochladen wartet auf ihr Ja mit Datei
und Website. **Prüf-Agent gebaut** (§ 4a): Vorschau-Adresse und Prüfschritte
im Formular („Umsetzung prüfen“); die Vorschau ist nur erreichbar, wenn die
Freigabe des Browsers sie nennt *und* PS-13 sie in `BROWSER_PREVIEW_ORIGINS`
führt (genaue Adresse mit Port, sonst bleibt das Firmennetz zu); jeder
Schritt wird als bestanden / nicht bestanden / nicht prüfbar mit
Bildschirmfoto festgehalten, das Prüfprotokoll im Bericht entsteht aus diesen
Einträgen (ausgelassene Schritte stehen als „nicht geprüft“ da).
**Offen:** Test gegen echte
Portale; Bildschirmfotos *für das Modell* (Bildmodelle) — bisher gehen sie
nur in den Bericht; `browser_scroll`. — **Fassung 6.** Stand
10.12.2026. Gehört zu [`AI-AGENTS-PLAN.md`](./AI-AGENTS-PLAN.md) (dort § 12
und Phase 4). Entscheidungen der Fachseite in § 6: **Playwright MCP**;
zwei Einsatzzwecke — **Recherche** und **prüfen, ob eine entwickelte
Umsetzung funktioniert**; der Agent bedient den Browser selbst, **Menschen
greifen nur ein, wo es nötig ist — vor allem zum Anmelden** (§ 4b); Suche
anbieterneutral, **zuerst Brave**; **alles läuft nebenbei** — während ein
Agent im Browser arbeitet, bleibt 0815 mit allen Modulen voll benutzbar
(§ 4c).

## 1. Die Frage

Ein Agent in MOD-18 soll im Browser arbeiten können: Seiten öffnen, lesen,
klicken, Formulare ausfüllen — und die Person sieht dabei **live zu**, kann
anhalten und übernehmen. Ist das sinnvoll, wie geht es, und wie passt es
zur früheren Entscheidung „keine Bildschirmsteuerung in 0815“?

## 2. Einordnung — kurz

- **Das ist etwas anderes als die abgelehnte Bildschirmsteuerung.**
  Abgelehnt war, die *Desktop-Software des Kunden* (BMD, SAP) über deren
  Oberfläche zu bedienen, als Ersatz für eine Schnittstelle. Ein
  **abgeschotteter Browser fürs offene Web** ist enger: eine
  Chromium-Instanz pro Lauf, ohne Zugang ins Firmennetz, ohne gespeicherte
  Passwörter, mit Liste erlaubter Websites. Das lässt sich kontrollieren.
- **Zwei Einsatzzwecke** (Entscheidung Fachseite):
  - **Recherche**: Förderprogramme und Ausschreibungen durchsuchen (passt
    zu MOD-14), Preise und Lieferzeiten bei Lieferanten nachsehen,
    öffentliche Register lesen, Wettbewerber beobachten.
  - **Umsetzung prüfen**: lässt der Kunde etwas entwickeln (eine
    Anpassung, eine Webseite, ein eigenes Modul), öffnet ein Prüf-Agent die
    Vorschau, geht die vereinbarten Schritte durch und legt einen Bericht
    mit Bildschirmfotos ab: was funktioniert, was nicht (§ 4a).
- **Nicht sinnvoll als unbeaufsichtigter Automat**, der kauft, bestellt
  oder Formulare abschickt. Browser-Agenten sind noch unzuverlässig (in
  OSWorld 2.0 schafft das beste System 20,6 % der langen Aufgaben
  vollständig) und **anfällig für Prompt-Injection durch Webseiten**.
- **Wichtigste technische Erkenntnis:** Agenten müssen den Browser nicht
  „sehen“. Mit dem **Barrierefreiheitsbaum** (Accessibility Snapshot) liest
  ein Modell die Seite als Text und klickt über Element-Referenzen — das
  geht mit **jedem Modell, das Werkzeuge kann, auch mit einem lokalen**.
  Screenshots sind nur eine Ergänzung für Modelle mit Bildverständnis.
- **Empfehlung:** in zwei Stufen. Zuerst **Web lesen ohne Browser**
  (Suche + Seite abrufen als Text) — billig, sicher, deckt die meisten
  Recherchen. Danach der **sichtbare Browser** mit Live-Ansicht und
  Übernahme, als eigener, abgeschotteter Dienst.

## 3. Recherche

### Wie ein Agent einen Browser bedient

| Ansatz | Wie | Modelle | Quelle |
| --- | --- | --- | --- |
| **Playwright MCP** (Microsoft, Open Source) | strukturierte Accessibility-Snapshots, Klick per Element-Referenz; Screenshot und „Vision-Modus“ (Koordinaten) optional | **jedes Text-Modell** mit Werkzeugen; Vision nur für Bildmodelle | [Playwright MCP](https://playwright.dev/mcp/introduction), [Snapshots](https://playwright.dev/mcp/snapshots), [Vision Mode](https://playwright.dev/mcp/vision-mode) |
| **Chrome DevTools MCP** (Google) | steuert Chrome über das DevTools-Protokoll; eher für Entwicklung und Fehlersuche; sammelt standardmäßig Nutzungsstatistik | jedes | [Chrome for Developers](https://developer.chrome.com/blog/chrome-devtools-mcp) |
| **Computer-Use-Modelle** (Claude, GPT, Gemini, offene wie UI-TARS, Qwen-CUA) | Screenshot rein, Mausklick raus | nur Modelle mit Bildverständnis, die dafür trainiert sind | [OSWorld 2.0](https://arxiv.org/html/2606.29537v1), [UI-Venus-2](https://arxiv.org/pdf/2609.00028) |

Ein Snapshot zeigt keine Farben, Abstände oder Diagramme auf Canvas; dafür
braucht es zusätzlich ein Bild ([DEV-Artikel](https://dev.to/pointchecknote/browser-automation-with-claude-playwright-mcp-why-accessibility-snapshots-beat-screenshots-2pke)).
Für Geschäftsrecherche ist Text fast immer genug.

### Wie zuverlässig

OSWorld 2.0 (108 lange, reale Aufgaben): bestes System 20,6 % vollständig,
54,8 % teilweise gelöst. Auf kürzeren Web-Benchmarks (WebVoyager) liegen
spezialisierte offene Modelle bei rund 89 %. Kurze, klar umrissene
Aufgaben klappen also gut, lange Abläufe nicht
([OSWorld 2.0](https://arxiv.org/html/2606.29537v1),
[UI-Venus-2](https://arxiv.org/pdf/2609.00028)).

### Wie gefährlich

Eine Webseite kann versteckte Anweisungen enthalten, die der Agent als
Auftrag liest. Gemessene Erfolgsraten solcher Angriffe (verschiedene
Aufbauten, nicht direkt vergleichbar): **23,6 %** ohne und **11,2 %** mit
Schutz bei Claude for Chrome; **31,5 % → 0,5 %** in einem späteren
Modellbericht; bei wiederholten Versuchen steigt die Rate wieder auf
33–63 %; NIST CAISI maß 81 % für neue Angriffe
([rogueai](https://rogueai.de/blog/ai-agent-prompt-injection-success-rate/),
[TheZeroNet](https://thezeronet.com/ai-browser-prompt-injection/),
[arXiv 2606.05233](https://arxiv.org/pdf/2606.05233)). Die Zahlen stammen
überwiegend aus Sekundärquellen — die Richtung ist aber eindeutig:
**Schutz im Modell reicht nicht, die Grenzen müssen im System liegen.**

Gefährlich wird es, wenn drei Dinge in einem Lauf zusammenkommen:
**private Daten** (0815, M365), **fremde Inhalte** (Webseite) und ein
**Weg nach außen** — und der Browser *ist* ein Weg nach außen: eine
aufgerufene Adresse kann Daten im Link mitnehmen.

### Live-Ansicht und Übernahme

Selbst betreibbare Lösungen zeigen den Browser live und lassen einen
Menschen übernehmen — entweder über das **Screencast des DevTools-
Protokolls** (Bilder direkt aus Chrome, kein Bildschirmserver nötig) oder
über **noVNC** auf einem virtuellen Bildschirm
([Steel Browser](https://github.com/steel-dev/steel-browser),
[agent-browser](https://github.com/AetherAI3/agent-browser),
[tab-live](https://github.com/tab-hammond/tab-live),
[auto-browser](https://github.com/LvcidPsyche/auto-browser)).
Steel ist Apache-2.0, selbst betreibbar, mit Sitzungsverwaltung und
Live-Ansicht; ohne eigene Anmeldung im Auslieferungszustand. Ein Chromium
braucht grob **200–500 MB RAM je gleichzeitiger Sitzung**; Steel empfiehlt
mindestens 4 GB für den Dienst ([Steel Docs](https://docs.steel.dev/overview/self-hosting/docker),
[Railway](https://railway.com/deploy/steel-browser)). Browserbase ist nur
als Cloud-Dienst verfügbar, Browserless hat eine kommerzielle Lizenz für
den Selbstbetrieb ([Browserless vs. Browserbase](https://www.browserless.io/blog/browserless-vs-browserbase)).

## 4. Entwurf

### Stufe 1: Web lesen ohne Browser (in MOD-18 Phase 1/2)

Zwei Werkzeuge, als **Konnektor „Web“** mit Freigabe wie jeder andere:

- `web_search(query)` — anbieterneutral: eine schmale Schnittstelle in
  PS-05, ein Adapter je Anbieter, **zuerst Brave Search API**; der Admin
  trägt Anbieter und Schlüssel ein (ohne: Werkzeug fehlt). Kosten je Anfrage
  zählen ins Kontingent des Konnektors.
- `web_read(url)` — Seite abrufen, Hauptinhalt als Text, Größe begrenzt;
  über PS-05 mit der vorhandenen Egress-Prüfung (keine privaten Adressen).
- Der Admin gibt einmal frei und wählt dabei **eine Regel, nicht jede
  Website** (Entscheidung Fachseite — Recherche heißt, Seiten zu finden,
  die vorher niemand kannte):
  - **„alle öffentlichen Websites“** (für Recherche gedacht), optional mit
    **Sperrliste** (z. B. Glücksspiel), oder eine **Liste erlaubter
    Websites**;
  - ob Agenten mit Firmendaten (0815, M365) im selben Lauf das Web lesen
    dürfen — dann gilt für diesen Lauf **nur die Liste** (Regel 3 unten).
- Dieselbe Regel gilt für den Browser-Konnektor (Stufe 2).

Das deckt den Großteil der Recherche ab, braucht keinen Browser, keine
neue Infrastruktur und funktioniert mit jedem Modell.

### Stufe 2: der sichtbare Browser (MOD-18 Phase 4)

**Wo er läuft: ein eigener Dienst, PS-13 „Browser“**, in einem eigenen
Container — nicht im Modul:

- Ein Browser-Engine lässt sich nicht aus Node-Bordmitteln bauen; als
  eigener Container bleibt jedes Modul bei `express` + `better-sqlite3`
  (CLAUDE.md Regel 6 — der Grund ist damit aufgeschrieben).
- **Abschottung**: der Browser erreicht nur das Internet, **nie** das
  Firmennetz oder die anderen 0815-Dienste (SSRF): jede Verbindung geht über
  einen eigenen Proxy der Sitzung, der nach der aufgelösten Adresse
  entscheidet, und der Container liegt in einem eigenen Docker-Netz. Er hat
  keine Zugangsdaten außer seinem eigenen Dienst-Token.
- **Angemeldet heißt vertraulich**: Sobald ein Browser eine Anmeldung hält
  (gemerkt oder von der Person), öffnet er eine fremde Website erst nach
  einem Ja der Person zur ganzen Adresse, und der Web-Konnektor desselben
  Laufs gilt als Lauf mit Firmendaten (PS-05).
- Ressourcen: eine Sitzung je Lauf, frisches Profil, nach dem Lauf
  gelöscht; Höchstzahl gleichzeitiger Sitzungen und Höchstdauer
  einstellbar.
- PS-13 kennt keine Agenten und kein MOD-18 (Abhängigkeitsrichtung), nur
  Sitzungen, Aufrufer und Regeln. Andere Module könnten ihn später nutzen.
- Bauweise (entschieden): PS-13 startet je Lauf einen Chromium;
  **Playwright MCP** hängt sich über das DevTools-Protokoll an
  (`--cdp-endpoint`) und steuert ihn für den Agenten (Snapshots, jedes
  Modell). PS-13 selbst (schlank, Node) hängt sich ebenfalls an — für das
  Live-Bild (Screencast), die **Eingaben der Person bei einer Übernahme**
  (`Input.dispatch…`), Website-Liste, Bestätigungen, Protokoll. Alle
  Werkzeug-Aufrufe des Agenten gehen durch PS-13, das sie während einer
  Übernahme anhält. Gespeicherte Anmeldungen lädt PS-13 als Storage State
  in den neuen Browser (§ 4b). Steel wird nicht gebraucht
  ([Playwright MCP Optionen](https://playwright.dev/mcp/configuration/options),
  [Storage & Authentication](https://playwright.dev/mcp/tools/storage)).

**Werkzeuge für den Agenten** (über PS-13):

| Werkzeug | Art |
| --- | --- |
| `browser_open(url)`, `browser_read()` (Snapshot als Text), `browser_screenshot()` (nur Bildmodelle), `browser_scroll`, `browser_back` | lesen |
| `browser_click(ref)`, `browser_type(ref, text)`, `browser_select(ref, value)` | bedienen — erlaubt, solange nichts abgeschickt wird |
| Formular absenden, Download, Datei hochladen, alles mit Zahlung | **hält an und fragt die Person** in der Live-Ansicht |

**Live-Ansicht in MOD-18** — im Lauf ein Feld „Bildschirm“. Der Agent
bedient den Browser; die Person sieht zu und **greift nur ein, wenn es
nötig ist**:

- zeigt den Browser live (DevTools-Screencast), daneben, was der Agent
  gerade tut und warum;
- Knöpfe **Anhalten**, **Fortsetzen**, **Abbrechen**;
- Bestätigungen („Formular an lieferant.at absenden?“) erscheinen hier als
  Ja/Nein — die Person entscheidet, der Agent führt aus;
- braucht der Agent eine **Anmeldung**, ein **Captcha** oder einen
  **zweiten Faktor**, hält er an und bittet die Person, kurz zu übernehmen
  (§ 4b); danach gibt sie zurück und er macht weiter;
- ein Lauf ohne zusehende Person hält an und meldet sich (PS-03), statt
  weiterzumachen.

### 4a. Umsetzung prüfen

Ein **Prüf-Agent** ist ein normaler Agent mit dem Konnektor „Browser“ für
genau eine Vorschau-Adresse:

- **Eingabe**: Vorschau-Adresse, Prüfschritte in Alltagssprache („Als
  Testkunde anmelden, Angebot anlegen, PDF öffnen — Summe muss 1.234,00 €
  sein“), optional Testzugang.
- **Ablauf**: der Agent geht die Schritte im Browser durch; die Person
  sieht live zu. Jeder Schritt bekommt *bestanden / nicht bestanden / nicht
  prüfbar* mit Bildschirmfoto.
- **Ergebnis**: ein Bericht in der Ablage von MOD-18 (Prüfprotokoll mit
  Fotos), wiederholbar nach jeder neuen Fassung — die Berichtsreihe zeigt,
  was sich geändert hat.
- **Netz**: Vorschauen liegen oft im Firmennetz. Die Freigabe des
  Konnektors nennt die Vorschau-Adresse ausdrücklich; nur diese Adresse
  darf PS-13 dann zusätzlich erreichen (`EGRESS_ALLOW_HOSTS` des Dienstes),
  sonst bleibt das Firmennetz gesperrt.
- **Grenze**: ein Prüf-Agent ersetzt keine automatisierten Tests im Code
  (bei 0815 Vitest-Suiten); er prüft, was ein Mensch beim Abnehmen prüfen
  würde.

Wer die Software entwickelt, ist eine eigene Frage — siehe
AI-AGENTS-PLAN § 16 (Entwickler-Agenten).

### 4b. Anmelden: der Agent erkennt es, ein Mensch loggt sich ein

Viele Seiten brauchen einen Zugang (Lieferantenportale, Förderportale,
Fachdatenbanken, Kundenportale). Der Agent soll dort arbeiten, **ohne je
ein Passwort zu kennen**. Vorbild ist der „Takeover“ von OpenAIs
Browser-Agenten: bei einer Anmeldung hält der Agent an und bittet die
Person, den Browser zu übernehmen; **während sie ihn bedient, werden keine
Bildschirmfotos gemacht**, Passwörter werden nicht erfasst; danach macht der
Agent weiter ([OpenAI Help](https://help.openai.com/en/articles/11752874-chatgpt-agent)).

**Erkennen — doppelt, nicht nur durch das Modell:**

- Das Modell meldet es selbst (`browser_request_help(reason: "login" |
  "captcha" | "second_factor" | "stuck")`), wenn es eine Anmeldeseite sieht.
- **PS-13 erkennt es unabhängig vom Modell** und hält den Agenten an:
  ein Passwortfeld im Snapshot, ein Feld für Einmalcodes
  (`autocomplete="one-time-code"`), ein Captcha-Rahmen (reCAPTCHA,
  hCaptcha, Turnstile), eine Weiterleitung zu einem bekannten Anmeldedienst
  (`login.microsoftonline.com`, `accounts.google.com` …), HTTP 401.
- **Der Agent kann nie in ein Passwort- oder Einmalcode-Feld tippen** —
  PS-13 lehnt `browser_type` dort ab. Auch ein manipulierter Agent kommt so
  nicht an Zugangsdaten und kann keine eingeben, die er irgendwo gelesen hat.

**Ablauf:**

```
Agent arbeitet ─► Anmeldung erkannt ─► Lauf hält an, Agent eingefroren
                                         │
               Person sieht zu?  ── ja ──┤ Hinweis im „Bildschirm“
                                  nein ──┤ Push/Mail über PS-03: „Agent X wartet
                                         │ auf deine Anmeldung bei portal.at“
                                         ▼
                        Person klickt „Übernehmen“ → bedient den Browser selbst
                        (Anmeldung, zweiter Faktor, Captcha)
                                         ▼
                        „Zurückgeben“ → Agent bekommt einen neuen Snapshot und
                        macht weiter, jetzt angemeldet
```

- Wartet niemand innerhalb der eingestellten Zeit (Standard 30 Minuten),
  wird der Lauf **pausiert** (nicht abgebrochen) und kann später
  fortgesetzt werden, solange der Browser noch lebt (Höchstdauer der
  Sitzung), sonst neu gestartet.
- **Während der Übernahme** sieht der Agent nichts: keine Snapshots, keine
  Bildschirmfotos, keine Werkzeug-Aufrufe; das Live-Bild geht nur an die
  Person; Tastatureingaben werden weder protokolliert noch gespeichert.
- „Übernehmen“ kann die Person auch von sich aus drücken, wenn der Agent
  hängt — dieselben Regeln.

**Wer übernehmen darf:** **nur die Person, für die der Lauf läuft**
(Entscheidung Fachseite) — sie meldet sich mit *ihrem* Konto an, also
handelt der Agent danach in ihrem Namen. Das gilt auch für gemeinsame
Firmenzugänge: angemeldet wird immer von der Person des Laufs, niemand
übernimmt für jemand anderen, auch `manage` nicht.

**Schutz vor Phishing über den Agenten** — das größte neue Risiko: eine
präparierte Seite könnte den Agenten auf eine *nachgemachte* Anmeldeseite
lenken und dann die Person bitten, sich dort anzumelden.

- Übernahme zur Anmeldung standardmäßig **nur auf Websites der
  Anmelde-Liste des Admins**, genauer Hostname; außerhalb verweigert PS-13
  die Übergabe und sagt warum. Auch bei „alle öffentlichen Websites“ gilt
  zum Anmelden diese Liste — lesen darf der Agent überall, anmelden nicht.
- Der Admin kann **„Personen bestätigen neue Anmelde-Websites selbst“**
  einschalten (Standard: **aus** — entschieden). Dann zeigt PS-13 bei einer
  unbekannten Website groß die echte Adresse und eine Warnung („Diese
  Website steht nicht auf der Liste. Melden Sie sich nur an, wenn Sie
  sicher sind, dass das die richtige Seite ist.“); bestätigt die Person,
  gilt die Website **für sie** als Anmelde-Website. Jede solche Bestätigung
  steht im Protokoll und als Hinweis beim Admin, der die Website sperren
  oder für alle auf die Liste setzen kann.
- Der „Bildschirm“ zeigt beim Übernehmen groß die **echte Adresse** und ob
  sie freigegeben ist („Sie melden sich an bei **portal.lieferant.at** ✓
  freigegeben“ bzw. „⚠ nicht auf der Liste“) — die Adresse kommt von
  PS-13, nicht vom Agenten.
- Anmeldedienste wie Microsoft oder Google stehen als eigene Einträge auf
  der Liste, wenn ein Portal über sie anmeldet.

**Anmeldung merken — für geplante Läufe:**

Ein Agent, der jeden Montag im Lieferantenportal nachsieht, soll nicht
jeden Montag eine Anmeldung brauchen.

- Nach der Übernahme fragt der „Bildschirm“: **„Anmeldung für spätere Läufe
  dieses Agenten merken?“** (Standard: nein; Höchstdauer 30 Tage —
  entschieden).
- Gemerkt werden die Cookies der Website (Storage State) — **nie das
  Passwort**. Verschlüsselt in PS-05, gebunden an **Person + Agent +
  Website**, mit Ablaufdatum (höchstens 30 Tage, oder früher, wenn die
  Website die Sitzung beendet).
- Unter **„Meine KI-Apps → Gespeicherte Anmeldungen“** sieht jede Person,
  welche Agenten bei welchen Websites angemeldet sind, und kann jede
  Anmeldung löschen. Verlässt jemand das Unternehmen, werden seine
  gespeicherten Anmeldungen gelöscht.
- Ist die gemerkte Anmeldung abgelaufen, erkennt PS-13 die Anmeldeseite
  wieder (siehe oben) und bittet erneut um Übernahme.

**Grenzen, die bleiben:**

- Manche Websites verbieten automatisierte Nutzung in ihren Bedingungen
  oder sperren Browser in Rechenzentren — dann hilft auch eine Anmeldung
  nicht. Das prüft der Admin je Website bei der Freigabe.
- Der Passwortmanager der Person füllt im Agenten-Browser nichts aus (es ist
  nicht ihr Browser); Einfügen aus der Zwischenablage geht.

### 4c. Läuft nebenbei — 0815 bleibt voll benutzbar

Anforderung der Fachseite: während ein Agent im Browser arbeitet (auch
mehrere gleichzeitig, auch während jemand zusieht oder sich anmeldet),
arbeiten alle Personen in allen Modulen ungestört weiter. Das wird an vier
Stellen sichergestellt:

**1. Der Browser läuft getrennt.** PS-13 ist ein eigener Container mit
**festen Ressourcengrenzen** (Arbeitsspeicher, CPU, Prozesse — in
`deploy/docker-compose.yml` bzw. `provision.mjs` gesetzt, z. B. 4 GB,
2 CPUs). Ein hängender oder speicherhungriger Chromium kann damit nur PS-13
ausbremsen, nie ein Modul. Höchstzahl gleichzeitiger Browser-Sitzungen
einstellbar (Standard 2); weitere Läufe **warten in einer Schlange** und
zeigen „wartet auf freien Browser“. Bei Bedarf läuft PS-13 auf einem
eigenen Rechner — es ist nur eine Adresse (`BROWSER_URL`).

**2. Läufe laufen im Hintergrund, nicht in einer Anfrage.** „Jetzt
ausführen“ antwortet sofort (202 mit Lauf-Nummer); die Schleife aus
Modellaufrufen und Werkzeugen läuft in einem **eigenen Arbeitsprozess**
von MOD-18 (Node `worker_threads`/Kindprozess, keine neue Abhängigkeit) mit
Höchstzahl paralleler Läufe. Die Oberfläche von MOD-18 bleibt dadurch
flüssig, auch wenn zehn Agenten gleichzeitig arbeiten. SQLite im WAL-Modus
(wie alle Module) mit kurzen Schreibtransaktionen.

**3. Agenten schonen die Module.** Ein Agent ruft die Module über ihre
MCP-Endpunkte auf wie ein Mensch über die Oberfläche — mit einer
**Bremse je Lauf und je Modul** (Aufrufe pro Sekunde, Antwortgröße). Ein
Agent, der hundert Rechnungen liest, darf das, aber gestreckt; Menschen
haben Vorrang, weil ihre Anfragen nie hinter einer Agenten-Schlange stehen.

**4. Zusehen blockiert nichts.**

- Der „Bildschirm“ ist kein Vollbild-Dialog: er lässt sich **in ein eigenes
  Fenster lösen** (Browserfenster bzw. Fenster der installierten App) oder
  als **kleine Vorschau** in der Ecke mitlaufen, während man in MOD-18
  weiterarbeitet.
- In **MOD-16 Mosaic** liegt MOD-18 als eigene Kachel neben den anderen
  Modulen — Agent zusehen links, Rechnungen bearbeiten rechts. In **MOD-15
  Workspace** zeigt ein Widget „Laufende Agenten“ mit Status.
- Das Live-Bild wird **nur gesendet, wenn jemand zusieht**, gedrosselt
  (wenige Bilder pro Sekunde, komprimiert); niemand sieht zu → keine Bilder,
  keine Last.
- Braucht ein Agent die Person (Anmeldung, Bestätigung), erfährt sie es
  **wo sie gerade arbeitet**: Hinweis im App-Badge und in der Shell, Push
  bzw. Mail über PS-03 (NOTIFICATIONS-PLAN) — sie muss nicht in MOD-18
  warten. Ein Klick öffnet den „Bildschirm“ direkt beim wartenden Lauf.
- Die Sitzung der Person in 0815 und die Browser-Sitzung des Agenten sind
  getrennt: abmelden aus 0815 oder ein Modul neu laden stört den Lauf nicht.

**Abnahme**: ein Lasttest im Demo-Stack (`deploy/smoke-stack.mjs` als
Ausgangspunkt) — zwei Browser-Läufe und fünf Agenten-Läufe gleichzeitig,
dabei werden Seiten und API-Aufrufe aller Module gemessen; die Antwortzeiten
dürfen sich gegenüber dem Leerlauf nur in einer festgelegten Grenze
verschlechtern. Kein CI-Test (zu schwankend), aber Pflicht vor jeder
Freigabe von PS-13.

### Regeln (im Gateway, nicht im Prompt)

1. **Browser ist ein Konnektor** und braucht eine Freigabe **durch den
   Admin**. Er wählt die Regel — „alle öffentlichen Websites“ mit
   Sperrliste oder eine Liste — und pflegt Liste, Sperrliste und
   Anmelde-Liste; nur er ändert sie. Navigation außerhalb der Regel wird
   abgelehnt.
2. **Der Agent kennt keine Passwörter echter Konten** und kann nicht in
   Passwort- oder Einmalcode-Felder tippen. Angemeldet wird durch einen
   Menschen per Übernahme, nur auf freigegebenen Websites (§ 4b). Einzige
   Ausnahme: **Testzugänge** einer Vorschau-Umgebung, verschlüsselt in
   PS-05, nur für deren Adresse gültig, mit dem Konnektor freigegeben
   (§ 4a). Cookies verschwinden mit dem Lauf, außer die Person lässt die
   Anmeldung ausdrücklich merken.
3. **Private Daten + Web im selben Lauf** nur, wenn die Freigabe das
   ausdrücklich erlaubt; dann darf der Browser **nur** die Websites der
   Liste aufrufen, **auch wenn sonst „alle öffentlichen“ gilt** — keine Adresse, die der Agent selbst zusammensetzt
   (sonst kann eine Seite ihn dazu bringen, Daten im Link wegzuschicken).
4. **Absenden, Hochladen, Bezahlen** immer nur nach Bestätigung durch einen
   Menschen in der Live-Ansicht.
5. **Seiteninhalt ist fremder Inhalt** (`source: external`); alle
   Schreibaktionen des Laufs in 0815 und M365 bleiben Vorschläge.
6. **Alles wird protokolliert**: aufgerufene Adressen, Aktionen,
   Bestätigungen, wer übernommen hat; Screenshots nur auf Wunsch und mit
   derselben Aufbewahrungsfrist wie die Läufe.

## 5. Kosten und Aufwand

- Stufe 1: rund **1 Woche** (zwei Werkzeuge, Freigabe, Tests).
- Stufe 2: rund **4–5 Wochen** (PS-13, Live-Ansicht, Bestätigungen,
  Abschottung; **Anmelden per Übernahme** mit Erkennung, Benachrichtigung,
  Phishing-Schutz und gemerkten Anmeldungen rund 1–1,5 Wochen davon; Tests
  gegen lokale Testseiten mit Anmeldeformular, Captcha-Attrappe, falscher
  Anmeldeseite und eingebauten Injection-Versuchen).
- Betrieb: ein zusätzlicher Container, 0,5 GB + 0,4 GB je gleichzeitigem
  Browser, mindestens 2 GB (`provision.mjs --browsers`, [SERVER-SIZING](./SERVER-SIZING.md)); jedes Modell mit
  Werkzeugen genügt, Bildmodelle sind optional.

## 6. Entscheidungen

| Frage | Entscheidung (Fachseite) |
| --- | --- |
| Reihenfolge | Erst „Web lesen“ ohne Browser, dann der sichtbare Browser. |
| Zweck | Recherche **und** Prüfen, ob eine entwickelte Umsetzung funktioniert. |
| Unterbau | **Playwright MCP** zuerst; Steel nicht nötig. |
| Live-Ansicht | Der Agent bedient den Browser; die Person sieht zu, bestätigt per Knopf und **übernimmt, wo nötig — vor allem zum Anmelden** (§ 4b). |
| Websuche | **Anbieterneutral**, zuerst **Brave Search API**. |
| Gemerkte Anmeldungen | Höchstens **30 Tage**. |
| Uploads | **Aus 0815, nach dem Ja der Person** — Dateien, die sie dem Agenten als „Unterlagen“ gibt; jedes Hochladen einzeln bestätigt. |
| Downloads | **Müssen funktionieren, mit Blick auf Sicherheit** — als **Anhang an den Bericht** (nur ungefährliche Dateiarten, nur nach dem Ja der Person). |
| Welche Websites | Der Admin gibt einmal mit einer **Regel** frei: „alle öffentlichen Websites“ (mit Sperrliste) für Recherche oder eine Liste. Streng bleibt es nur bei **Firmendaten im selben Lauf** (nur Liste) und beim **Anmelden** (Anmelde-Liste). |
| Neue Anmelde-Websites | Der Admin kann erlauben, dass Personen sie selbst bestätigen — **Standard aus**; jede Bestätigung sieht der Admin und kann sperren. |
| Wer übernimmt | **Nur die Person, für die der Lauf läuft** — auch bei Firmenzugängen. |
| Nebenbei | Browser-Läufe dürfen 0815 nie ausbremsen; alle Module bleiben voll benutzbar (§ 4c). |

### Zur Websuche

Playwright MCP ersetzt die Such-API nicht: der Browser öffnet Seiten, deren
Adresse er kennt; um Seiten zu *finden*, braucht `web_search` eine
Such-API. Über die Website einer Suchmaschine zu suchen scheitert an
Bot-Sperren und verstößt meist gegen deren Nutzungsbedingungen.
Vergleiche 2026: [Eden AI](https://www.edenai.co/post/best-web-search-apis-for-ai-agents),
[Dupple](https://dupple.com/learn/best-search-apis-for-ai-agents.md),
[Parallel BrowseComp](https://parallel.ai/articles/best-ai-search-for-agents),
[Brave](https://brave.com/learn/best-search-api-2026) — Brave hat einen
eigenen, von Google unabhängigen Index.
