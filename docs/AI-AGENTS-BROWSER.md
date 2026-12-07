# KI-Agenten — ein Browser, den der Agent bedient und den man sieht

Status: **Recherche und Einordnung, nicht umgesetzt.** Stand 07.12.2026.
Gehört zu [`AI-AGENTS-PLAN.md`](./AI-AGENTS-PLAN.md) (dort § 12 und Phase 4).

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
- **Sinnvoll für Recherche und Webportale ohne Schnittstelle**: Förder-
  programme und Ausschreibungen durchsuchen (passt zu MOD-14), Preise und
  Lieferzeiten bei Lieferanten nachsehen, öffentliche Register lesen,
  Wettbewerber beobachten, Daten aus einem Portal holen, in das sich die
  Person vorher selbst einloggt.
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

- `web_search(query)` — über eine konfigurierte Suchschnittstelle (der
  Admin trägt Anbieter und Schlüssel ein; ohne: Werkzeug fehlt).
- `web_read(url)` — Seite abrufen, Hauptinhalt als Text, Größe begrenzt;
  über PS-05 mit der vorhandenen Egress-Prüfung (keine privaten Adressen).
- Freigabe legt fest: erlaubte Websites (Liste oder „alle öffentlichen“),
  ob Agenten mit Personendaten im selben Lauf das Web lesen dürfen.

Das deckt den Großteil der Recherche ab, braucht keinen Browser, keine
neue Infrastruktur und funktioniert mit jedem Modell.

### Stufe 2: der sichtbare Browser (MOD-18 Phase 4)

**Wo er läuft: ein eigener Dienst, PS-13 „Browser“**, in einem eigenen
Container — nicht im Modul:

- Ein Browser-Engine lässt sich nicht aus Node-Bordmitteln bauen; als
  eigener Container bleibt jedes Modul bei `express` + `better-sqlite3`
  (CLAUDE.md Regel 6 — der Grund ist damit aufgeschrieben).
- **Abschottung**: der Container erreicht nur das Internet, **nie** das
  Firmennetz oder die anderen 0815-Dienste (SSRF), und hat keine
  Zugangsdaten außer seinem eigenen Dienst-Token.
- Ressourcen: eine Sitzung je Lauf, frisches Profil, nach dem Lauf
  gelöscht; Höchstzahl gleichzeitiger Sitzungen und Höchstdauer
  einstellbar.
- PS-13 kennt keine Agenten und kein MOD-18 (Abhängigkeitsrichtung), nur
  Sitzungen, Aufrufer und Regeln. Andere Module könnten ihn später nutzen.
- Bauweise: Chromium + **Playwright MCP** im Container als Steuerung
  (Snapshots, jedes Modell), davor ein schlanker PS-13-Teil in Node für
  Anmeldung, Sitzungen, Website-Liste, Protokoll und Live-Bild (DevTools-
  Screencast). Alternative: Steel als fertiger Unterbau — prüfen, ob seine
  Sitzungs-API und Live-Ansicht ohne eigene Anpassungen passen.

**Werkzeuge für den Agenten** (über PS-13):

| Werkzeug | Art |
| --- | --- |
| `browser_open(url)`, `browser_read()` (Snapshot als Text), `browser_screenshot()` (nur Bildmodelle), `browser_scroll`, `browser_back` | lesen |
| `browser_click(ref)`, `browser_type(ref, text)`, `browser_select(ref, value)` | bedienen — erlaubt, solange nichts abgeschickt wird |
| Formular absenden, Download, Datei hochladen, alles mit Zahlung | **hält an und fragt die Person** in der Live-Ansicht |

**Live-Ansicht in MOD-18** — im Lauf ein Feld „Bildschirm“:

- zeigt den Browser live (Screencast), daneben, was der Agent gerade tut
  und warum;
- Knöpfe **Anhalten**, **Übernehmen** (die Person klickt und tippt selbst,
  z. B. für eine Anmeldung oder ein Captcha), **Zurückgeben**, **Abbrechen**;
- Bestätigungen („Formular an lieferant.at absenden?“) erscheinen hier;
- ein geplanter Lauf ohne zusehende Person hält bei einer Bestätigung an
  und meldet sich (PS-03), statt weiterzumachen.

### Regeln (im Gateway, nicht im Prompt)

1. **Browser ist ein Konnektor** und braucht eine Freigabe mit **Liste
   erlaubter Websites**. Navigation außerhalb wird abgelehnt.
2. **Keine gespeicherten Passwörter.** Anmelden tut die Person selbst per
   Übernahme; Cookies verschwinden mit dem Lauf.
3. **Private Daten + Web im selben Lauf** nur, wenn die Freigabe das
   ausdrücklich erlaubt; dann darf der Browser **nur** die Websites der
   Liste aufrufen — keine Adresse, die der Agent selbst zusammensetzt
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
- Stufe 2: rund **3–4 Wochen** (PS-13, Live-Ansicht, Übernahme,
  Bestätigungen, Abschottung, Tests gegen lokale Testseiten mit
  eingebauten Injection-Versuchen).
- Betrieb: ein zusätzlicher Container mit 2–4 GB RAM; jedes Modell mit
  Werkzeugen genügt, Bildmodelle sind optional.

## 6. Zu entscheiden

1. **Stufe 1 zuerst?** Empfehlung ja — sie liefert den Großteil des Nutzens
   für einen Bruchteil des Risikos.
2. **Suchschnittstelle** für `web_search`: welche (z. B. eine europäische)?
   Kostet je Anfrage, Schlüssel trägt der Admin ein.
3. **Steel als Unterbau** oder eigener schlanker Dienst mit Playwright MCP?
   Entscheidung nach einem Probeaufbau.
