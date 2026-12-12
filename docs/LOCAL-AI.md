# KI auf dem eigenen Server

Wie 0815 KI ohne Anbieterkonto betreibt: offene Modelle auf dem Server des
Kunden, über PS-14 Local Models, hinter PS-04 AI Platform. Was die Dienste
genau tun, steht in ihren READMEs
([PS-14](../platform/ps-14-local-models/README.md),
[PS-04](../platform/ps-04-ai-platform/README.md)); hier steht, warum es so
gebaut ist, was gemessen wurde und was jedes Modul von einem Modell braucht.

## 1. Der Weg einer Anfrage

```
Modul ──HTTP──▶ PS-04 ──▶ Klasse „small“: 1. lokales Modell, 2. …
                  │                      (Rang, von der Administration)
                  ├──▶ PS-14 ──▶ Engine (Ollama, eigener Container, Netz local-ai)
                  └──▶ Anbieter (nur wenn die Administration einen freigibt)
```

- **PS-04 bleibt die eine Tür.** Freigaben, Budgets, die Regel für
  personenbezogene Daten und das Aufrufprotokoll gelten für lokale Modelle
  genauso. Kein Modul ruft PS-14 direkt auf.
- **Lokal zuerst.** PS-04 übernimmt die bereiten Modelle von PS-14 von
  selbst: Preis 0, personenbezogene Daten erlaubt, ihre Klasse aus dem
  Katalog, vor jedem Anbietermodell derselben Klasse. Ein Anbieter kommt nur
  dazu, wenn die Administration einen verbindet und freigibt.
- **Ausweichen nur bei Unerreichbarkeit.** Ruft ein Modul eine Klasse auf,
  nimmt PS-04 das erste passende Modell. Das nächste kommt nur, wenn eines
  nicht antwortet: Warteschlange voll, Laden, Zeitüberschreitung, 5xx. Eine
  Ablehnung wie Budget aufgebraucht oder personenbezogene Daten ist die
  Antwort, kein Grund, es woanders zu versuchen. Die Antwort sagt, ob
  ausgewichen wurde (`routing`).
- **Wer wartet, geht vor.** Ein Mensch, der auf eine Antwort wartet
  (`interactive`), kommt in PS-14 vor jedem geplanten Agentenlauf
  (`background`).

## 2. Welche Modelle, und warum diese

Aufgenommen wird ein Modell nur, wenn drei Dinge stimmen:

1. **Lizenz Apache 2.0 oder MIT**, auf der Modellkarte gelesen und im
   Katalog verlinkt. „Offene Gewichte“ allein reicht nicht: Llama schränkt
   Nutzung und Weitergabe ein, Qwen 2.5 3B steht unter einer
   Forschungslizenz.
2. **Die gemessenen Gewichte sind festgelegt** (Digest). Eine Engine, die
   etwas anderes lädt, löscht es wieder.
3. **Die Auswertung ist bestanden** (`npm run eval` in PS-04, § 3).

| Katalog-ID | Klasse | Lizenz | Download | Speicher beim Antworten | Ergebnis | Zeit für alle 10 Aufgaben |
| --- | --- | --- | --- | --- | --- | --- |
| `gemma4-e4b` | small | Apache 2.0 | 6,6 GB | 7,5 GB | **100 %** | 405 s |
| `qwen3.5-4b` | small | Apache 2.0 | 3,3 GB | 4,3 GB | **96 %** | 577 s |
| `qwen3.5-9b` | medium | Apache 2.0 | 6,6 GB | 7,0 GB | **100 %** | 1320 s |

Gemessen am 11.12.2026 auf dem Referenzserver: 4 vCPU, 15 GB RAM, keine GPU,
Q4-Gewichte, Temperatur 0, Kontext 12 288 Token, Ollama 0.40.21. Je ein
Durchlauf, also Richtwerte.

**Der Speicher ist gemessen, nicht geschätzt.** Gemma 4 hielt beim Antworten
7,3 GB, die Engine selbst meldete 0,6 GB. Deshalb rechnet PS-14 mit den
Katalogwerten und nicht mit dem, was die Engine meldet. Das Gleiche gilt für
die GPU: Die Engine meldete auf einem Server ohne GPU Grafikspeicher.

**Durchgefallen** (unter 90 % oder mit Fehlern bei Werkzeugen):

| Modell | Ergebnis | Warum nicht |
| --- | --- | --- |
| Ministral 3 8B | 95 % | Hat die Summe der offenen Rechnungen selbst ausgerechnet, falsch; doppelt so langsam wie Gemma 4. |
| Granite 4.1 8B | 92 % | Rechnung anhand ihrer Nummer nicht gefunden; 1024 s. |
| Qwen 2.5 7B | 80 % | Kam von der Rechnungsnummer nicht zur Rechnungs-ID; Lagerartikel nicht genannt. |
| Granite 4 tiny | 79 % | Schnell (17,6 Token/s), aber wählt bei 19 Werkzeugen öfter das falsche. |

**Denken bleibt aus.** Qwen 3.5 denkt, wenn man es nicht abschaltet. In der
Auswertung verbrauchte es damit die ganze Antwortlänge und gab nach einer
Minute eine leere Antwort zurück.

## 3. Die Auswertung

`npm run eval -- --tier small` in PS-04 (oder `--model-id <n>`) stellt zehn
Aufgaben, wie 0815 sie einem Modell wirklich stellt. Ein Regelwerk bewertet
die Antworten, kein weiteres Modell:

| Aufgabe | Was geprüft wird |
| --- | --- |
| `overdue` | Richtiges Werkzeug, alle Rechnungsnummern, die Summe richtig übernommen |
| `chain` | Erst den Kunden suchen, dann mit dessen ID das Konto abfragen |
| `three` | Drei Module in einer Frage: Rechnungen, CRM-Wiedervorlagen, Förderfristen |
| `stock` | Nachbestellen: das richtige Werkzeug, die richtigen Artikel |
| `byid` | Von der Rechnungsnummer zur ID, dann die Positionen |
| `notool` | Wetter: kein Werkzeug aufrufen und nichts erfinden |
| `report` | Wochenbericht als Markdown-Tabelle, kein Werkzeug doppelt |
| `extract` | Eingangsrechnung in Felder (Beträge in Cent, IBAN, Daten) |
| `classify` | Vier Tickets nach Kategorie und Priorität einordnen |
| `draft` | Antwortentwurf auf Deutsch, Sie-Form, mit den Fakten |

Die Werkzeuge sind die 19 echten Definitionen aus fünf Modulen, so viele,
wie ein Assistent auf einmal hätte. Ihre Antworten sind feste Testdaten.
Gemessen wird also nur, was das Modell wählt und was es aus den Antworten
macht. Die Auswertung läuft über den ganzen Weg: PS-04 (Klasse, Budget),
PS-14 (Warteschlange) und die Engine. Sie stellt ihre Anfragen als
`background`, damit niemand auf demselben Server wartet. Ab 90 % gilt sie
als bestanden (Exit-Code 0).

Ein neues Modell oder eine neue Engine-Version kommt erst nach diesem Lauf
in den Katalog (`platform/ps-14-local-models/server/catalog.ts`,
`deploy/local-models.mjs`). Die Zahlen kommen dann mit Datum hierher.

## 4. Was gemessen wurde, außer dem Ergebnis

- **Wiederverwendeter Präfix.** Mit 19 Werkzeugen (~3 080 Token) dauerte die
  erste Anfrage 41,7 s. Die beiden nächsten dauerten 19,3 s und 20,4 s,
  obwohl der Aufrufer die Werkzeuge in umgekehrter Reihenfolge schickte. Die
  Engine nahm 2 052 Token aus dem Cache. Das klappt, weil PS-14 Werkzeuge
  immer gleich ordnet und ihre Schlüssel sortiert.
- **Kaltstart.** Ein Modell von der Platte zu laden dauerte 20–44 s, unter
  Last deutlich länger. Deshalb setzt `provision.mjs` für PS-04
  `PROVIDER_TIMEOUT_SECONDS=600`. Mit den üblichen 120 s gab PS-04 einen
  ladenden Gemma auf und wich auf Qwen 3.5 4B aus, das dann ebenfalls laden
  musste.
- **Ein Modell zur Zeit.** Zwei geladene Modelle überschreiten die
  Speichergrenze der Engine. PS-14 entlädt deshalb vorher, und die Engine
  läuft mit `OLLAMA_MAX_LOADED_MODELS=1` und `OLLAMA_NUM_PARALLEL=1`.
- **Geschwindigkeit:** Die Eingabe läuft mit 130–620 Token/s, die Ausgabe
  mit 3–7 Token/s auf 4 vCPU. Eine Antwort von 300 Wörtern dauert eine
  Minute oder länger. Das passt zu Agenten in der Nacht, im Gespräch ist es
  zäh. Mit einer GPU ist es ein Vielfaches schneller
  (`--local-model-gpu`).

## 5. Was jedes Modul vom Modell braucht

| Modul | Aufgabe | Weg heute | Lokal geeignet |
| --- | --- | --- | --- |
| MOD-18 KI-Agenten | Werkzeuge wählen, Berichte schreiben, das Interview | **Klasse** (`tier`, neue Agenten: „small“) | Ja, mit ≤ ~8 Aktionen je Agent und Zeitplan in der Nacht. Das Formular weist darauf hin. |
| MOD-12 Support | Antwortentwurf | **Klasse „small“**, als personenbezogen markiert; ohne eingerichtete Klasse der frühere Aufruf | Ja, die Auswertung prüft genau das (`draft`). |
| MOD-04 Rechnungen | Eingangsrechnung in Felder lesen | über PS-15 (`/api/read/invoice`), das PS-04 `/api/extract` ruft; in den Einstellungen wählbar: **Klasse** (`tier:small`, `tier:medium`) oder ein Anbieter; Standard aus | Ja für Text und PDF mit Textebene (`extract`), mit vorgegebener JSON-Form; der Text kommt nicht ins Protokoll. Gescannte Bilder brauchen ein Bildmodell, das der Katalog nicht hat. |
| KI-Apps über MCP | Fragen an die Module | das Modell des KI-Assistenten, nicht 0815 | Nicht betroffen. |

**Warum höchstens ~8 Aktionen:** Jede Beschreibung einer Aktion ist Teil
jeder Frage. Ein kleines Modell verliert bei einer langen Liste den
Überblick. Granite 4 tiny wählte bei 19 Werkzeugen öfter das falsche, und
auch die guten Modelle brauchen für jede weitere Aktion Rechenzeit.

## 6. Was später kommt

- Ein Bildmodell im Katalog, damit auch Scans im Haus gelesen werden.
- Antworten streamen: PS-04 streamt noch nicht zu seinen Aufrufern.
- Budget je Modul statt je Modell.
- Datenklassen: Eine Klasse, deren Modelle personenbezogene Daten nie
  verlassen dürfen, statt der Ja/Nein-Freigabe je Modell.
- Weitere Anbieter mit kostenlosem Kontingent (Groq, OpenRouter,
  Cloudflare) über die vorhandene Verbindung `openai-compatible`. Nichts
  davon ist Grundlage: Ein kostenloses Kontingent kann morgen weg sein, und
  die Daten verlassen das Haus.

## 7. Bereitstellen

```sh
node deploy/provision.mjs … --modules mod-18-ai-agents,… --local-model qwen3.5-4b
#                                                       [--local-model-gpu]
```

Oder im Einrichtungsassistenten unter „Was im Hintergrund mitläuft“ → „KI auf
diesem Server“. Die Speichergrenze der Engine ist der gemessene Bedarf des
Modells plus 1 GB. PS-14 bekommt dieselbe Zahl und lehnt alles ab, was nicht
hineinpasst. Größe des Servers: `docs/SERVER-SIZING.md` § 5.
