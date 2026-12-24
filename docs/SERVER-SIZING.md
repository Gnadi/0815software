# Servergröße — was andere KMU-Produkte verlangen, was 0815 braucht

Stand 10.12.2026. Anlass: Frage 11 der Fachseite („recherchieren, welche
Servergrößen andere KMU-Produkte verlangen“). Diese Seite fasst die Recherche
zusammen, stellt eigene Messungen daneben und leitet daraus Größen für einen
0815-Kundenstack ab.

## 1. Was andere verlangen

Die Hersteller nennen selten eine feste Untergrenze. Die meisten Zahlen
stammen aus Foren, von Hostern oder Partnern. Sie sind Richtwerte, keine
Zusagen.

| Produkt | Kleiner Betrieb | Wachsend | Quelle, Art |
| --- | --- | --- | --- |
| **Odoo** (selbst betrieben) | 1–10 Personen: 1–2 Kerne, 2–4 GB RAM | 10–50 Personen: 2–4 Kerne, 4–8 GB; ab ~90 Personen App- und Datenbank-Server getrennt | Partner und Forum ([VentorTech](https://ventor.tech/odoo/odoo-hardware-requirements/), [Odoo-Forum](https://www.odoo.com/forum/help-1/hardware-needed-for-on-premises-enterprise-with-25-users-186145)). Faustregel: 1 Worker je ~6 gleichzeitige Personen, Kerne × 2 + 1 Worker. |
| **ERPNext** | 8 GB RAM, 4 vCPU gelten als realistisches Minimum für den Alltag; 4 GB nur zur Vorführung | 16 GB | Hoster und Leitfäden ([SSD Nodes](https://www.ssdnodes.com/learn/self-host-erpnext-vps), [ZimaSpace](https://shop.zimaspace.com/pages/erpnext-hardware-requirements)). Frappe selbst nennt keine Untergrenze. |
| **Nextcloud** (Dateien + Office) | 3–10 Personen: 8 GB | 10–50 Personen mit Talk: 16 GB+ | Offizielle Doku nennt nur 512 MB je Prozess ([Nextcloud](https://docs.nextcloud.com/server/stable/admin_manual/installation/system_requirements.html)); Größen vom Hoster ([DreamHost](https://www.dreamhost.com/blog/nextcloud-vps/)). |
| **Dolibarr** | 512 MB–4 GB, 1–2 vCPU | 2–4 GB „verlässlich“ | Hoster und Forum ([IONOS](https://www.ionos.com/pro/cloud-apps/a/dolibarr), [Dolibarr-Forum](https://www.dolibarr.org/forum/t/what-server-resources-to-buy/24111)). |
| **Microsoft Business Central** (on-premises) | 8 GB nur für den Dienst; ein gemeinsamer Server mit SQL: 16 GB, 4 Kerne | getrennte Server à ~8 GB | Microsoft ([v19-Anforderungen](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/deployment/system-requirements-business-central-v19)), Partner ([OnPoint](https://onpointserv.atlassian.net/wiki/spaces/MBCKB/pages/435488500/Dynamics+365+Business+Central+Server+Requirements)). |
| **SAP Business One (HANA)** | HANA-VM nicht unter 64 GB RAM | per SAP-Sizing-Tool | SAP ([VMware-Leitfaden](https://blogs.sap.com/2014/09/10/sap-business-one-version-for-sap-hana-on-vmware-vsphere-guide/), [Hardware Requirements Guide](https://help.sap.com/http.svc/rc/011000358700000244612011e/9.3/en-US/B1_Hardware_Requirements_Guide.pdf)). |
| **Headless Chromium** (Browser-Agenten) | 300–500 MB je gleichzeitiger Sitzung als Planungswert | Browserless: Standard 10 Sitzungen je Instanz | [Browserless](https://docs.browserless.io/enterprise/private-deployment/performance), [Blog](https://www.browserless.io/blog/observations-running-headless-browser); Chrome selbst nennt keine Zahl. |

Kurz: Für ein KMU mit 10–25 Personen ist **8 GB RAM, 4 vCPU** die Größe, die
ERPNext, Nextcloud und die Partner für Odoo nennen. Business Central will 16 GB
auf einem Server, SAP B1 auf HANA ein Vielfaches davon.

## 2. Was 0815 braucht — gemessen

- **Ein Modul oder Dienst** (Node + Express + SQLite, gebaut, im Leerlauf):
  **~70 MB** RSS (MOD-03 gemessen). Ein vollständiger Stack hat 18 Module und
  13 Dienste (PS-14 nur auf Wunsch dazu), also 31 Prozesse: **rund 2,2–3 GB**
  inklusive Puffer für Last. Jeder Container darf höchstens 1 GB belegen
  (`mem_limit`), damit ein Speicherleck nicht den ganzen Server trifft; das ist
  eine Obergrenze, kein Bedarf.
  Eine eigene Datenbank-Server-Instanz gibt es nicht; jede Datenbank ist eine
  SQLite-Datei im Prozess. Das ist der Hauptunterschied zu Odoo, ERPNext und
  BC, wo PostgreSQL, MariaDB oder SQL Server einen großen Teil des Speichers
  belegen.
- **Ein Browser in PS-13** (Chromium und der Playwright-MCP-Prozess je
  Sitzung), gemessen als PSS auf einer einfachen Seite: **erste Sitzung
  ~400 MB, jede weitere ~225 MB**, davon ~75 MB für Playwright MCP. Echte
  Portale mit viel Skript liegen höher. Zum Planen gilt **400 MB je Browser**,
  dazu 0,5 GB Grundlast.
- **KI-Modelle** laufen nur auf Wunsch auf dem Server (PS-14,
  `--local-model`, § 5). Sonst ruft PS-04 die freigegebenen Anbieter auf und
  braucht dafür nichts.

## 3. Empfehlung für einen 0815-Kundenstack

| Größe | Für | CPU | RAM | Platte (SSD) |
| --- | --- | --- | --- | --- |
| **Klein** | bis ~10 Personen, ohne Browser-Agenten oder mit 1 Browser | 2 vCPU | 4 GB | 40 GB |
| **Standard** | 10–50 Personen, 2–3 Browser gleichzeitig | 4 vCPU | 8 GB | 80 GB |
| **Groß** | 50–150 Personen oder 5–10 Browser gleichzeitig | 8 vCPU | 16 GB | 160 GB |

Die Platte wächst vor allem mit Belegen und Anhängen (E-Rechnungen, Dateien
von Agenten-Läufen) und mit den lokalen Sicherungen; Sicherungen gehören
zusätzlich außer Haus (`docs/BACKUP-RESTORE.md`).

**Einordnung:** 0815 „Standard“ entspricht dem, was ERPNext und Nextcloud für
dieselbe Firmengröße nennen, und liegt unter Business Central (16 GB) und weit
unter SAP B1 (≥ 64 GB). Ohne Browser kommt 0815 mit der Hälfte aus, ähnlich
wie Odoo für kleine Betriebe.

## 4. Folgerung für die Bereitstellung

Bisher gab `deploy/provision.mjs` PS-13 fest 2 GB, obwohl
`BROWSER_MAX_SESSIONS` bis 20 erlaubt. Laut Messung tragen 2 GB nur **etwa 4
echte Browser**. Bei mehr Sitzungen hätte der Kernel Chromium mitten im Lauf
beendet, statt den Lauf auf einen freien Browser warten zu lassen.

Jetzt nimmt `provision.mjs --browsers <n>` (1–20, Standard 2) die Zahl der
Browser entgegen. Es setzt `BROWSER_MAX_SESSIONS` und legt die Speichergrenze
fest: **0,5 GB + 0,4 GB je Browser, mindestens 2 GB**. Für 10 Browser sind das
4,5 GB; der Host braucht dafür die Größe „Groß“. Die CPU-Grenze bleibt bei
1,5 Kernen: Zu wenig CPU macht Browser nur langsamer, nicht 0815
(AI-AGENTS-BROWSER § 6). Abgesichert durch `deploy/test/provision.test.ts`
(„grows the memory ceiling …“).

## 5. KI auf dem eigenen Server (PS-14)

Ein lokales Modell ist der größte Posten im Stack. Die Engine bekommt eine
eigene Speichergrenze: den beim Antworten gemessenen Bedarf des Modells plus
1 GB (`deploy/local-models.mjs`). Die Werte kommen aus der Messung in
`docs/LOCAL-AI.md`.

| Modell (`--local-model`) | Grenze der Engine | Download | Server mit 0815 „Standard“ |
| --- | --- | --- | --- |
| `qwen3.5-4b` | 5,2 GB | 3,3 GB | **16 GB RAM**, 4 vCPU, 100 GB SSD |
| `qwen3.5-9b` | 7,8 GB | 6,6 GB | **16 GB RAM**, 4–8 vCPU, 100 GB SSD |
| `gemma4-e4b` | 8,3 GB | 6,6 GB | **16 GB RAM**, 4–8 vCPU, 100 GB SSD |

- **RAM:** Stack (~3 GB) + Browser (2 GB) + Engine + Betriebssystem. Mit
  8 GB passt kein Modell daneben. Der Einrichtungsassistent rechnet die
  Engine in seinen Richtwert ein.
- **CPU:** Ein Modell rechnet mit allen Kernen, die es bekommt. Auf 4 vCPU
  dauert eine Werkzeug-Antwort 20–120 s. Das passt zu Agenten in der Nacht,
  im Gespräch ist es zäh. Mehr Kerne helfen etwa linear, eine GPU um ein
  Vielfaches (`--local-model-gpu`, NVIDIA Container Toolkit auf dem Host).
- **Platte:** Die Gewichte liegen im Volume `ps14-engine-models` und werden
  nicht gesichert: Nach einem Verlust lädt PS-14 sie wieder, geprüft am Digest.
- **Zum Vergleich:** Ein Cloud-Anbieter braucht auf dem Server nichts, kostet
  aber je Anfrage, und die Texte verlassen das Haus.

