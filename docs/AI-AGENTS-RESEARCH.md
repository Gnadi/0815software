# KI-Agenten — Recherche: Konnektoren, MCP-Server, Freigaben

Stand: **07.12.2026.** Grundlage für [`AI-AGENTS-PLAN.md`](./AI-AGENTS-PLAN.md).

> **Nachtrag:** Abschnitt 8 ist durch die Entscheidung vom 07.12.2026
> überholt — eigene Adapter für BMD, SAP und DATEV werden **nicht** gebaut;
> angebunden wird nur Microsoft 365, alles andere über den allgemeinen
> MCP-Konnektor. Die Befunde zu den Systemen bleiben gültig.
Viele Quellen zu MCP sind Anbieter-Blogs mit Eigeninteresse; wo nur solche
vorliegen, steht das dabei. Herstellerangaben (Microsoft Learn, Google for
Developers, SAP Developers, modelcontextprotocol.io) haben Vorrang. Vor der
Umsetzung jedes Konnektors die Herstellerdoku erneut prüfen — dieser Markt
ändert sich im Monatsrhythmus.

## 1. Kurzfassung

1. **MCP ist der Standard für KI-Konnektoren**, aber **nur die großen
   Cloud-Anbieter liefern selbst einen Server**: Microsoft 365, Business
   Central (online), Google Workspace, HubSpot, Atlassian, Notion, Stripe,
   Shopify. **Die Kernsysteme österreichischer KMU haben keinen** — BMD,
   RZL, DATEV, SAP Business One, Lexware, sevDesk, Personio: nur
   Drittanbieter- oder Community-Server.
2. Daraus folgt: **wir brauchen beides** — einen MCP-Client für die Cloud-
   Welt *und* eigene Adapter für BMD, SAP Business One und Co. Ein reiner
   „MCP-Katalog“ ließe genau die Systeme aus, um die es dem Kunden geht.
3. **Freigaben lösen alle großen Anbieter gleich:** ein Agent ist zuerst
   privat; mit einzelnen Personen teilen geht ohne Admin; *unternehmensweit
   veröffentlichen* geht über einen Katalog, meist mit Admin-Freigabe.
   Konnektoren fügt **nur ein Admin** hinzu, Werkzeuge einzeln steuerbar.
4. **Das größte Sicherheitsthema ist die Änderung nach der Freigabe**
   („Rug Pull“, „Tool Poisoning“): ein MCP-Server ändert still seine
   Werkzeugbeschreibungen. Gegenmittel überall: freigegebene Definitionen
   festschreiben (Hash), bei Änderung sperren bis zur neuen Freigabe.
5. **Anmeldung pro Person** ist dort möglich und besser, wo das Zielsystem
   OAuth kann (M365, Google, HubSpot …): der Agent sieht dann genau, was
   die Person dort sieht. Für BMD/SAP-Webservices bleibt meist ein
   technischer Firmenzugang — dann muss *unser* System festlegen, wer ihn
   nutzen darf.

## 2. Zielgruppe: welche Software österreichische KMU einsetzen

Eine belastbare Marktanteilsstudie für Österreich gibt es öffentlich nicht.
Die Segmente laut erp-software.org (Herausgeberbeitrag, keine Studie):

| Segment | Systeme |
| --- | --- |
| Rechnungswesen / Kanzlei | **BMD**, RZL, dvo; DATEV (DATEV Österreich endet laut Quelle 2028) |
| KMU-ERP | mesonic WinLine, Aptean (rs2, JET), **SAP Business One**, **Dynamics 365 Business Central**, proALPHA, abas, Odoo |
| Büro / Zusammenarbeit | **Microsoft 365** (vorherrschend), Google Workspace |
| CRM, Shop, Zahlungen | HubSpot, Pipedrive; Shopify, WooCommerce; Stripe |
| Lohn / HR | BMD, Personio |

BMD meldet für 2025/26 rund 103,5 Mio. € Umsatz (ORF OÖ) — der
Platzhirsch im österreichischen Rechnungswesen. 0815software selbst
schreibt bereits **BMD-NTCS-Buchungsimporte und DATEV-EXTF-Stapel**
(MOD-04 `GET /api/exports/bmd.csv`, `datev.csv`).

## 3. Konnektoren im Einzelnen

### Microsoft 365 — offiziell, mehrere Wege

- **Work IQ MCP** (`https://workiq.svc.cloud.microsoft/mcp`, Anmeldung über
  Entra ID): ein Endpunkt für Mail, Kalender, Teams, SharePoint/OneDrive,
  Personen; Lesen, Anlegen, Ändern, Löschen; Microsoft empfiehlt ihn für
  neue Projekte.
- **Lizenz unklar**: die neue Work-IQ-Übersicht sagt *unabhängig* von einer
  Copilot-Lizenz, abgerechnet nach Verbrauch (Copilot Credits); ältere
  Agent-365-Seiten und Community-Doku verlangen eine Copilot-Lizenz je
  Nutzer. Für KMU mit Business Premium ohne Copilot ist das entscheidend →
  **beim ersten Kunden im Tenant testen**.
- **Fallback ohne Work IQ**: Microsoft Graph direkt über PS-05 (Anbieter
  `microsoft` existiert dort schon, OAuth). Mehr Eigenarbeit, aber
  lizenzfrei und vorhersehbar.
- **Business Central**: offizieller MCP-Server, GA seit 01.04.2026 (online),
  Standard-APIs GA seit 12.06.2026, Datenabfragen noch Vorschau, Gebühren
  angekündigt. **On-Premises: kein offizieller Server.**

### Google Workspace — offiziell

Neun MCP-Server (u. a. Gmail, Drive, Kalender, Docs, Sheets), GA laut
Google seit 24.11.2026; Gratis-Kontingent 5 000 Anfragen/Tag je Projekt und
Produkt. Laut einer Sekundärquelle müssen KI-Werkzeuge ab 01.02.2027 *über*
diese Server statt über die REST-APIs gehen — bei Google selbst prüfen.

### SAP — zwei verschiedene Welten

- **S/4HANA**: offizieller Weg ist das **MCP Gateway der SAP Integration
  Suite** (eigene MCP-Server aus APIs, OData oder RFC bauen, über Developer
  Hub veröffentlichen); setzt passende Integration-Suite-Edition voraus.
  SAPs **API-Richtlinie** (FAQ 1.3, Juni 2026) nennt die bereitgestellten
  Wege; ob ein eigener MCP-Server zulässig ist, ist laut Kommentatoren
  unklar → **lizenzrechtlich mit dem Kunden/SAP-Partner klären**.
- **SAP Business One** (typisch für KMU): **kein offizieller MCP-Server.**
  Kommerziell (Versino, beim Kunden installiert) oder Open Source
  (HelpCode-ai/sap-mcp-server). Technische Basis ist der **Service Layer**
  (OData/REST) — gut selbst anzubinden.
- Joule (SAPs eigener Assistent) nutzt MCP intern; eine Claude-Anbindung an
  Joule wurde angekündigt, Status unklar. Für uns nicht relevant.

### BMD NTCS — kein MCP, eigener Adapter nötig

- Kein offizieller MCP-Server, kein freier Community-Server (Stand
  09–11/2026, mehrere Quellen). Kommerzielle Drittanbieter (Pexon,
  WorkAist) mit vorwiegend lesenden Werkzeugen.
- Schnittstellen: **BMD-Webservice (SOAP)**, **ASCII-/XML-Importe**,
  DATEV- und ebInterface-Konverter; Umfang **abhängig von Version und
  Lizenz**, keine öffentliche API-Referenz. NTCS ist laut Pexon
  „dateibasiert und asynchron, keine Abfrage-API“.
- BMD hat eigene KI im Produkt (BMD Fox, eigene Lizenzen).
- **Folgerung:** BMD-Konnektor = unser eigener Adapter: Schreiben als
  Importdatei (wie MOD-04 heute) mit Freigabe, Lesen über den Webservice,
  soweit der Kunde ihn lizenziert hat. Zugang über einen BMD-Partner klären.

### DATEV — kein MCP

Kein Hersteller-Server, keine Ankündigung (11/2026). Wege: DATEVconnect
(lokale REST-Schnittstelle, nur im Kanzleinetz), EXTF-Dateien, DATEV-
Online-APIs mit Partnerprogramm. In Österreich wegen des angekündigten
Endes 2028 nachrangig.

### Weitere

| System | Offizieller MCP-Server | Anmerkung |
| --- | --- | --- |
| HubSpot | ja, `mcp.hubspot.com`, GA 04/2026 | OAuth |
| Atlassian (Jira/Confluence) | ja, Rovo MCP, `mcp.atlassian.com` | OAuth 2.1 |
| Notion | ja, `mcp.notion.com/mcp` | OAuth |
| Stripe | ja, `mcp.stripe.com` | Schlüsseltypen ändern sich 12/2026 |
| Shopify | ja, mehrere | Angaben uneinheitlich |
| Lexware Office, sevDesk | nein, nur Community | REST-API vorhanden |
| Personio, weclapp, Xentral, JTL, Odoo | kein Hersteller-Server gefunden | Drittanbieter-Gateways (AnythingMCP) |
| RZL, mesonic WinLine, dvo | nichts gefunden | Herstellerkontakt nötig |

Sammelliste für den deutschsprachigen Raum:
[pexon-consulting/mcp-server-deutschland](https://github.com/pexon-consulting/mcp-server-deutschland)
(138 Einträge, Drittanbieter).

## 4. Das MCP-Protokoll — was ein Client heute können muss

- Aktuelle Fassung **2026-07-28** (ersetzt 2025-11-25; nächste geplant
  30.03.2027). Transport für entfernte Server: **Streamable HTTP**.
- Anmeldung: der MCP-Server ist OAuth-2.1-Resource-Server, veröffentlicht
  **Protected Resource Metadata (RFC 9728)**; Clients prüfen den Aussteller
  (RFC 9207). **Dynamic Client Registration ist abgekündigt** zugunsten von
  **Client ID Metadata Documents** — d. h. wir veröffentlichen ein
  Metadaten-Dokument unter einer festen URL, statt uns bei jedem Server zu
  registrieren. Stabile Erweiterungen: *Client Credentials* (Maschinen-
  zugang) und *Enterprise-Managed Authorization* (Freigabe über den
  Identitätsanbieter der Firma).
- **Offizielle MCP Registry** (seit 09/2025): öffentlicher Katalog, nimmt
  **keine privaten Server**; Firmen sollen eigene, private Registries
  betreiben, die die öffentliche spiegeln und ergänzen (gleiche OpenAPI).
  GitHub Copilot und ServiceNow machen das so.
- **Lokale Server (stdio, „npx …“)** sind Programme, die auf dem Rechner
  laufen. In einem Server-Produkt hieße das: fremden Code ausführen. Alle
  Unternehmensprodukte binden *entfernte* Server an; Claude Enterprise sagt
  ausdrücklich, lokale Server der Nutzer fallen nicht unter die
  Admin-Regeln.

## 5. Wie andere Agenten und Konnektoren freigeben

| | Microsoft 365 Copilot / Copilot Studio | ChatGPT Enterprise | Claude Team/Enterprise |
| --- | --- | --- | --- |
| Agent anlegen | jede Person, **zuerst privat**; per Beschreibung im Gespräch („describe your agent“), System fragt nach und füllt das Formular | GPTs (werden abgelöst durch „Plugins“, neue GPTs seit 26.10.2026 gesperrt) | Projekte/Skills |
| Mit Personen teilen | ohne Admin, nur an benannte Personen; Admin kann das abschalten | Admin legt Teilungsstufen fest (nur Einladung / Workspace / weiter) | — |
| Unternehmensweit | **Einreichen beim Katalog → Admin prüft → „Built by your org“**; Freigabe heißt sichtbar, nicht automatisch für alle zugänglich | Workspace-weit, Admin steuert | — |
| Konnektor hinzufügen | Admin (Agent 365, Integrated Apps) | **nur Admin**: anlegen → Werkzeuge scannen → als Entwurf testen → veröffentlichen | **nur Owner** |
| Werkzeuge einzeln | ja | ja, je Aktion, mit Rollen | ja: *immer erlauben / Freigabe nötig / gesperrt* |
| Änderung am Server | — | **Werkzeugliste eingefroren**, Admin aktualisiert von Hand | — |
| Identität des Agenten | eigene **Entra Agent ID** je Agent, mit verantwortlicher Person („Sponsor“) | — | Enterprise-Managed Auth über den IdP |

Copilot Studio erstellt Agenten aus einer Beschreibung von bis zu 1 000
Zeichen und **fragt umso weniger nach, je genauer die Beschreibung ist** —
genau das Interview-Muster aus unserem Plan.

## 6. Sicherheit

- **Tool Poisoning**: versteckte Anweisungen in Werkzeugbeschreibungen oder
  -schemata — das Modell liest sie als Befehl. MCP selbst hat keinen Schutz
  dagegen (CSA, mehrere Quellen).
- **Rug Pull**: der Server ändert ein Werkzeug *nach* der Freigabe. Ein
  bekannter Fall: Cursor prüfte Definitionen nach der ersten Freigabe nicht
  erneut.
- **Gegenmittel (Konsens)**: freigegebene Definition je Werkzeug hashen und
  festschreiben; jede Abweichung → Werkzeug gesperrt bis zur neuen
  Freigabe; nur einzeln freigegebene Werkzeuge, nicht „alles vom Server“;
  ein Gateway, das Anfragen *und* Antworten sieht; Allowlist von Servern
  und Werkzeugen, nicht von Registries.
- **Gateways** als fertige Produkte: IBM ContextForge (Apache-2.0, Python,
  1.0 im Mai 2026), Docker MCP Gateway (MIT, Go, Container je Server),
  Microsoft MCP Gateway (Kubernetes). Für uns keine Option als Abhängigkeit
  (CLAUDE.md Regel 6, andere Laufzeit) — aber Vorbild für PS-05.

## 7. Recht (Österreich/EU, keine Rechtsberatung)

- **AI Act Art. 4 — KI-Kompetenz**: gilt seit 02.02.2025 für jeden Betrieb,
  der KI einsetzt; Form frei. Das Modul kann helfen (Hinweise beim ersten
  Agenten, wer welchen Agenten nutzt — Nachweis), ersetzt keine Schulung.
- **Art. 50 — Transparenz**: seit 02.08.2026; wer mit einem KI-System
  interagiert, muss das erkennen können. Relevant, sobald ein Agent Texte
  an Kunden entwirft, die verschickt werden → im Plan entschieden (§ Datenschutz und Transparenz).
- **Hochrisiko-Pflichten (Art. 26)**: laut Digital Omnibus verschoben
  (Anhang III ab 02.08.2027); Bürowerkzeuge sind normalerweise nicht
  Hochrisiko — Agenten für Personalentscheidungen *wären* es (Anhang III
  Nr. 4). → im Plan ausschließen.
- **DSGVO**: AVV mit jedem Modellanbieter, Personendaten nur an freigegebene
  Modelle (Plan: Merkmal je Modell). Anlaufstelle in Österreich: KI-
  Servicestelle der RTR; Beratung förderbar über KMU.DIGITAL.

## 8. Was daraus für den Plan folgt

1. Konnektoren auf **drei Wegen**: entfernter MCP-Server (Cloud), eigener
   Adapter (BMD, SAP B1, DATEV, RZL — dort, wo es keinen MCP-Server gibt),
   generisch REST/OData aus einer OpenAPI-Datei. Kein Ausführen lokaler
   MCP-Programme auf unserem Server.
2. **PS-05 wird unser MCP-Gateway**: Zugangsdaten, festgeschriebene
   Werkzeugdefinitionen, Sperre bei Änderung, Allowlist, Protokoll. Die
   Durchsetzung sitzt im Gateway, nicht nur im Modul.
3. **Konnektor-Freigabe mit Versionen**: Entwurf → Test → Freigabe → aktiv;
   jede Änderung (auch vom Server) ist eine neue Version, die wieder
   freigegeben werden muss.
4. **Werkzeugbeschreibung, die das Modell sieht, ist die freigegebene** —
   nicht die, die der Server gerade schickt.
5. **Anmeldung pro Person wo möglich** (M365, Google, HubSpot), technischer
   Firmenzugang nur wo nötig (BMD, SAP B1).
6. **Agenten: privat → geteilt → veröffentlicht**, wie bei Microsoft.
7. **Kosten und Kontingente** auch auf Konnektorseite (Work IQ nach
   Verbrauch, BC-Gebühren angekündigt, Google 5 000/Tag).
8. Für M365 **beide Wege** vorbereiten (Work IQ und Graph), weil die
   Lizenzfrage pro Kunde verschieden ausgehen kann.

## Quellen

Microsoft
- [Work IQ MCP overview](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/work-iq/mcp/overview)
- [Work IQ overview (Lizenzierung)](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/work-iq/)
- [Understand MCP server options in Agent 365](https://learn.microsoft.com/en-us/microsoft-agent-365/tooling-servers-overview)
- [Work IQ CLI](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/work-iq/cli)
- [Work IQ Lizenz — Microsoft Q&A](https://learn.microsoft.com/en-us/answers/questions/6077573/work-iq-api-access-through-the-remote-mcp-endpoint)
- [Work IQ MCP: Setup, Tools and Licensing (Drittanbieter)](https://fenbs.ai/blog/work-iq-mcp)
- [Business Central: enhanced MCP server (Release Plan 2026 W1)](https://learn.microsoft.com/en-us/dynamics365/release-plan/2026wave1/smb/dynamics365-business-central/create-agentic-experiences-enhanced-mcp-server)
- [Business Central: more data with MCP](https://learn.microsoft.com/en-us/dynamics365/release-plan/2026wave1/smb/dynamics365-business-central/unlock-more-business-central-data-mcp-server-enhancements)
- [Which ERPs have an MCP server? (11/2026)](https://www.transformance.ai/blog-posts/erp-mcp-servers)
- [Agents admin guide for Microsoft 365](https://learn.microsoft.com/en-us/copilot/microsoft-365/agent-essentials/m365-agents-admin-guide)
- [Manage agents in the Microsoft 365 admin center](https://learn.microsoft.com/en-us/microsoft-365/admin/manage/manage-copilot-agents-integrated-apps?view=o365-worldwide)
- [Share and manage agents built in Agent Builder](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/agent-builder-share-manage-agents)
- [Submit to org catalog](https://learn.microsoft.com/microsoft-365/copilot/extensibility/agent-builder-submit-to-org-catalog)
- [Agent creation using conversational builder](https://learn.microsoft.com/kk-kz/training/modules/create-copilots-copilot-studio/copilot-creation-with-natural)
- [Copilot Studio governance 2026 (Drittanbieter)](https://www.epcgroup.net/blog/copilot-studio-agent-governance-nine-controls-dependency-order-october-2026)

Google
- [Configure the Google Workspace MCP servers](https://developers.google.com/workspace/guides/configure-mcp-servers)
- [All Google Workspace MCP server tools](https://developers.google.com/workspace/guides/mcp-server-tools)
- [Workspace Updates: agent tools and security (05/2026)](https://workspaceupdates.googleblog.com/2026/05/agent-tools-and-security-updates-for-workspace-developers.html)
- [Google requiring AI agents to use Workspace MCP servers (Sekundärquelle)](https://flaviocopes.com/google-workspace-mcp/)

SAP
- [Build and Govern MCP Servers with SAP Integration Suite](https://developers.sap.com/tutorials/btp-integration-suite-mcp-gateway/)
- [Third-Party MCP Access to SAP Solutions](https://architecture.learning.sap.com/docs/ref-arch/137800)
- [A2A and MCP for AI Agent Interoperability at SAP](https://architecture.learning.sap.com/docs/ref-arch/76ec36)
- [SAP API Policy: What AI Agents and MCP Servers May Do (Kommentar)](https://innfactory.ai/en/blog/sap-api-policy-ai-agents-mcp/)
- [HelpCode-ai/sap-mcp-server (Open Source)](https://github.com/HelpCode-ai/sap-mcp-server)
- [SAP MCP Server Überblick (Drittanbieter)](https://www.datarails.com/blog/sap-finance-mcp-server/)

BMD, DATEV, DACH
- [BMD NTCS 2026: ERP, Accounting & API Guide](https://www.pragma-code.de/en/blog-bmd-systemhaus-erp-accounting-api-guide)
- [Is there an MCP server for BMD NTCS? (Dectria)](https://www.dectria.com/en/mcp-directory/bmd/)
- [BMD NTCS MCP Server (Pexon, kommerziell)](https://pexon.com/connectors/bmd-ntcs)
- [KI-Agent für BMD NTCS (WorkAist, kommerziell)](https://workaist.com/en/integrations/bmd-ntcs)
- [BMD-Schnittstelle (EA Digital Solutions)](https://www.ea-digitalsolutions.at/posts/bmd-schnittstelle)
- [DATEV MCP-Server: Anbieter im Vergleich 2026](https://fynsight.de/ratgeber/mcp-server-fuer-datev)
- [Claude mit DATEV verbinden (Stand 2026)](https://www.workflow-agentur.com/ratgeber/mcp-server-datev)
- [ppronobis/datev-mcp-server (Open Source)](https://github.com/ppronobis/datev-mcp-server)
- [pexon-consulting/mcp-server-deutschland](https://github.com/pexon-consulting/mcp-server-deutschland)
- [Lexware Office: MCP server? (Dectria)](https://www.dectria.com/en/mcp-directory/lexoffice/)
- [AnythingMCP (Gateway, Drittanbieter)](https://github.com/pamod-madubashana/anythingmcp)
- [ERP-Markt Österreich (erp-software.org)](https://erp-software.org/erp-weltweit/oesterreich/)

Weitere Anbieter
- [MCP Server Ecosystem Reference 2026](https://hidekazu-konishi.com/entry/mcp_server_ecosystem_reference_2026.html)
- [Best Remote MCP Servers in 2026](https://www.openhelm.ai/blog/best-remote-mcp-servers-2026)

MCP-Protokoll und Registry
- [MCP 2026-07-28: what changes for authentication (WorkOS)](https://workos.com/blog/mcp-2026-spec-agent-authentication)
- [MCP 2026-07-28 changelog (Stacktree)](https://stacktr.ee/blog/mcp-2026-spec-changes)
- [MCP Authorization: OAuth 2.1, RFC 9728 and CIMD](https://www.ajayk.sh/blog/mcp-authorization-oauth-explained-2026/)
- [MCP Registry — About](https://modelcontextprotocol.io/registry/about.md)
- [MCP Registry preview (09/2025)](https://blog.modelcontextprotocol.io/posts/2025-09-08-mcp-registry-preview/)
- [GitHub: MCP private registry enforcement](https://docs.github.com/en/enterprise-cloud@latest/copilot/reference/enterprise-administrators/mcp-private-registry-enforcement)

Freigaben bei ChatGPT und Claude
- [Managing GPT access in Enterprise workspaces (OpenAI)](https://help.openai.com/articles/8555535)
- [How to share a GPT within a workspace (OpenAI)](https://help.openai.com/en/articles/9083988-how-to-share-gpt-within-workspace)
- [ChatGPT MCP: Setup, Plans, and Limits](https://coworker.ai/blog/chatgpt-mcp)
- [Claude Enterprise security: admin controls and connectors](https://composio.dev/content/claude-enterprise-security)
- [IT admin controls for MCP connectors in Claude and ChatGPT](https://elaichi.ai/blog/it-admin-controls-mcp-connectors/)
- [Enterprise-Managed MCP Connectors](https://anomity.ai/blog/anthropic-enterprise-managed-mcp-connectors-idp-governance/)

Sicherheit
- [CSA Research Note: MCP Tool Poisoning](https://labs.cloudsecurityalliance.org/research/csa-research-note-mcp-tool-poisoning-ai-agent-exfiltration-2/)
- [MCP Tool Poisoning and Rug Pull Attacks](https://neuraltrust.ai/blog/mcp-tool-poisoning)
- [MCP tool poisoning and rug pulls: pin what you approved](https://www.xalgorix.com/blog/mcp-tool-poisoning-rug-pull-defense)
- [MCP Supply Chain Security](https://www.agenticfabriq.com/blog/mcp-supply-chain-security)
- [Best Open Source MCP Gateways in 2026](https://geekflare.com/open-source/mcp-gateway/)

Recht
- [WKO: AI Act — was Unternehmen wissen müssen](https://www.wko.at/digitalisierung/ai-act-eu)
- [WKO: Rechtliche Rahmenbedingungen, KI-Servicestelle](https://www.wko.at/digitalisierung/ki-guidelines/rechtliche-rahmenbedingungen-ki-servicestelle)
- [Art. 4 KI-Kompetenz](https://artificialintelligenceact.eu/de/article/4/)
- [EU-KI-Verordnung 2026 — Pflichten für KMU](https://brandauer-rechtsanwaelte.at/2026/05/19/eu-ki-verordnung-pflichten-kmu-2026/)
- [Transparenzpflicht ab 2. August](https://www.boerse-express.com/news/articles/eu-ai-act-transparenzpflicht-fuer-ki-systeme-ab-2-august-921996)
