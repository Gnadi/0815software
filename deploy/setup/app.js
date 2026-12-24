// Setup assistant — the page. Plain browser JavaScript, no build step, no
// dependencies: everything it decides is decided by the server (setup.mjs),
// which in turn asks provision.mjs. This file only collects answers, shows
// what they lead to, and explains it.
'use strict';

// ── Texts ────────────────────────────────────────────────────────────────────

const T = {
  de: {
    brand: 'Einrichtung', language: 'Sprache',
    'step.welcome': 'Willkommen', 'step.customer': 'Kunde & Domain', 'step.modules': 'Module', 'step.platform': 'Plattform',
    'step.company': 'Firmendaten', 'step.server': 'Server & DNS', 'step.generate': 'Erzeugen', 'step.backup': 'Backups', 'step.launch': 'Prüfen & Starten',
    back: 'Zurück', next: 'Weiter', copy: 'Kopieren', copied: 'Kopiert', show: 'Anzeigen', hide: 'Verbergen', optional: '(optional)', remove: 'Entfernen',
    'welcome.title': 'Einen Kundenstack einrichten',
    'welcome.lead': 'Dieser Assistent führt Schritt für Schritt durch die Einrichtung: Module auswählen, Firmendaten eintragen, Domain und Backups festlegen — und am Ende läuft alles. Jede Entscheidung wird erklärt; nichts wird geschrieben, bevor Sie im Schritt „Erzeugen“ bestätigen.',
    'welcome.how': 'So läuft es ab',
    'welcome.how1': 'Sie wählen die Module, die der Kunde lizenziert hat. Die nötigen Plattformdienste kommen automatisch dazu.',
    'welcome.how2': 'Sie tragen Domain und Firmendaten ein. Alle Passwörter und Schlüssel werden sicher und neu erzeugt.',
    'welcome.how3': 'Der Assistent schreibt den fertigen Stack (Docker Compose, Caddy, .env) in einen Ordner und richtet die Backups ein.',
    'welcome.how4': 'Ein Probelauf prüft alles ohne Docker; danach starten Sie den Stack mit einem Klick oder auf dem Server.',
    'welcome.how4c': 'Sie starten den Stack mit einem kopierten Befehl; der Assistent prüft danach, ob jedes Modul antwortet.',
    'welcome.system': 'Ihr System',
    'welcome.node': 'Node.js {v}', 'welcome.nodeOld': 'Node.js {v} — bitte auf Version 22 oder neuer aktualisieren',
    'welcome.docker': 'Docker Compose gefunden ({v})', 'welcome.noDocker': 'Docker nicht gefunden — nur zum Starten auf diesem Rechner nötig. Erzeugen, Prüfen und Backups funktionieren auch ohne.',
    'welcome.os': 'Betriebssystem: {v}',
    'welcome.start': 'Neuen Stack einrichten', 'welcome.existing': 'Bestehende Stacks', 'welcome.existingHelp': 'Einen schon erzeugten Stack ändern, z. B. weil ein Modul dazukommt. Alle Passwörter und Schlüssel bleiben dabei erhalten.',
    'welcome.edit': 'Bearbeiten', 'welcome.generated': 'erzeugt {v}',
    'customer.title': 'Für wen ist der Stack?',
    'customer.lead': 'Ein Stack gehört genau einem Kunden: eigene Datenbanken, eigene Schlüssel, eigene Domain.',
    'customer.company': 'Firmenname', 'customer.companyHelp': 'Nur als Vorlage für den Kurznamen und die Rechnungsangaben.',
    'customer.slug': 'Kurzname', 'customer.slugHelp': 'Benennt den Stack und den Ordner. Nur Kleinbuchstaben, Ziffern und Bindestriche, z. B. „blaustern“.',
    'customer.domain': 'Domain', 'customer.domainHelp': 'Unter dieser Domain erreicht der Kunde alles. Jedes Modul bekommt eine eigene Subdomain, z. B. invoicing.{d}.',
    'customer.language': 'Sprache der Firma', 'customer.languageHelp': 'In dieser Sprache schreibt der Stack von selbst: Benachrichtigungen, E-Mails, Dokumente. Auf den Bildschirmen wählt jede Person ihre eigene.', 'generate.language': 'Sprache',
    'customer.acme': 'E-Mail für Zertifikate', 'customer.acmeHelp': 'Let’s Encrypt schreibt hierhin, wenn ein HTTPS-Zertifikat Probleme macht. Eine Adresse Ihres Betriebs, nicht des Kunden.',
    'customer.owner': 'Anmeldung des ersten Owners', 'customer.ownerHelp': 'Mit dieser Adresse meldet sich der Kunde das erste Mal an und legt alle weiteren Personen an. Standard: admin@{d}. Es wird nichts dorthin gesendet.',
    'generate.owner': 'Erste Anmeldung', 'generate.ownerHelp': 'Die Benutzerverwaltung legt diesen Owner beim ersten Start an — Demo-Konten gibt es im Betrieb nicht. Mit diesem Zugang in einem Modul anmelden, das Passwort ändern und die übrigen Personen anlegen.',
    'customer.advanced': 'Erweitert', 'customer.org': 'Organisation in der Benutzerverwaltung', 'customer.orgHelp': 'Standard: der Kurzname. Nur ändern, wenn der Kunde schon eine andere Organisation hat.',
    'modules.title': 'Welche Module hat der Kunde?',
    'modules.lead': 'Jedes Modul ist eine eigene Anwendung. Wählen Sie, was lizenziert ist — später dazunehmen geht jederzeit.',
    'modules.search': 'Suchen …', 'modules.all': 'Alle', 'modules.none': 'Keine', 'modules.count': '{n} ausgewählt',
    'tag.sso': 'Gemeinsame Anmeldung', 'tag.ownLogin': 'Eigene Anmeldung', 'tag.app': 'Als App installierbar', 'tag.reports': 'Liefert Berichtsdaten', 'tag.source': 'Wertet andere Module aus',
    'platform.title': 'Was im Hintergrund mitläuft',
    'platform.lead': 'Die Module nutzen gemeinsame Plattformdienste — Anmeldung, Benachrichtigungen, Protokoll und mehr. Es kommen nur die Dienste dazu, die Ihre Auswahl wirklich braucht.',
    'platform.services': 'Plattformdienste ({n})', 'platform.neededBy': 'gebraucht von', 'platform.allExtra': 'auf Wunsch dabei',
    'platform.ticker': 'Zeitgeber', 'platform.tickerText': 'Ein kleiner Begleitprozess stößt regelmäßig geplante Arbeit an (Erinnerungen, Zahlungsabgleich …) bei: {v}.',
    'platform.bridges': 'Verbindungen zwischen Modulen', 'platform.bridgesText': 'Diese Module arbeiten direkt zusammen, weil beide im Stack sind:',
    'platform.options': 'Optionen',
    'platform.allServices': 'Alle Plattformdienste mitstarten', 'platform.allServicesHelp': 'Sinnvoll, wenn bald weitere Module dazukommen. Kostet etwas mehr Arbeitsspeicher.',
    'platform.source': 'Datenquelle für das Berichtswesen', 'platform.sourceNone': 'Eigene Daten (eigenständig)', 'platform.sourceHelp': 'Das Berichtswesen kann die Datenbank eines anderen Moduls nur lesend auswerten. Ohne Auswahl arbeitet es mit eigenen Daten.',
    'platform.sourceViews': '{n} veröffentlicht Berichtsansichten — das Berichtswesen sieht nur diese, nie die internen Tabellen.',
    'platform.browsers': 'Gleichzeitige Browser für KI-Agenten: {n}', 'platform.browsersHelp': 'Jeder Browser braucht rund 400 MB Arbeitsspeicher. Für die meisten Betriebe reichen 2.',
    'platform.mail': 'E-Mail-Versand', 'platform.mail.none': 'Keiner — Benachrichtigungen bleiben im Protokoll', 'platform.mail.smtp': 'Eigener Mailserver (SMTP, z. B. Exchange)', 'platform.mail.resend': 'Resend (Versanddienst im Internet)',
    'platform.mailHelp': 'Für Einladungen, Freigaben und Erinnerungen. Im Firmennetz ist der eigene Mailserver der Weg, der ohne Internet auskommt. Server und Absender tragen Sie im nächsten Schritt ein.',
    'platform.ai': 'KI auf diesem Server', 'platform.aiNone': 'Keine — KI nur über Anbieter, die Sie in PS-04 freigeben', 'platform.aiHelp': 'Das Modell läuft auf Ihrem Server: keine Kosten pro Anfrage, und kein Text verlässt das Haus. Es braucht so viel Arbeitsspeicher wie angegeben zusätzlich und wird beim ersten Start heruntergeladen. Ohne Grafikkarte dauert eine Antwort Sekunden bis Minuten — gut für nächtliche Agenten, zäh im Gespräch.',
    'platform.aiModel': '{id} — Klasse {tier}, {gb} GB Arbeitsspeicher, {dl} GB Download', 'platform.aiGpu': 'NVIDIA-Grafikkarte verwenden', 'platform.aiGpuHelp': 'Nur wenn der Server eine hat und das NVIDIA Container Toolkit installiert ist.',
    'platform.ebics': 'Bankanbindung (PS-12) ist dabei', 'platform.ebicsText': 'Der Schlüssel EBICS_KEY_SECRET schützt die Bankschlüssel. Geht er verloren, muss die Bankverbindung neu beantragt werden (INI-Brief, Tage ohne Zahlungen). Der Assistent bewahrt ihn bei späteren Änderungen automatisch — und die Backups sichern ihn mit.',
    'company.title': 'Firmendaten des Kunden',
    'company.lead': 'Diese Angaben stehen auf Rechnungen und Angeboten. Sie werden direkt in die Konfiguration geschrieben — kein Nachbearbeiten von Dateien nötig.',
    'company.none': 'Für diese Auswahl sind keine Firmendaten nötig.',
    'company.missing': '{n} Angabe(n) fehlen noch. Sie können weitergehen und sie später nachtragen — der Probelauf meldet sie dann, und auf Rechnungen stünde „FILL-ME-IN“.',
    'set.SMTP_HOST': 'Mailserver', 'set.SMTP_HOSTHelp': 'Name oder Adresse im Firmennetz, z. B. mail.firma.internal',
    'set.SMTP_SECURE': 'Verschlüsselung', 'set.SMTP_SECUREHelp': 'starttls (Port 587), tls (Port 465) oder none (nur interne Relays, braucht SMTP_ALLOW_PLAINTEXT=true)',
    'set.SMTP_PORT': 'Port', 'set.SMTP_PORTHelp': 'Leer: 587, 465 oder 25 je nach Verschlüsselung.',
    'set.SMTP_USER': 'Benutzer am Mailserver', 'set.SMTP_PASSWORD': 'Passwort am Mailserver', 'set.SMTP_PASSWORDHelp': 'Leer, wenn der Server diesen Rechner ohne Anmeldung annimmt.',
    'set.SMTP_ALLOW_PLAINTEXT': 'Unverschlüsselt erlauben', 'set.SMTP_ALLOW_PLAINTEXTHelp': 'Nur „true“ bei Verschlüsselung none.',
    'set.SMTP_CA_FILE': 'Zertifikat der Firmen-CA', 'set.SMTP_CA_FILEHelp': 'z. B. /certs/ca.crt — die Datei gehört als ca.crt in den Ordner certs/mail des Stacks.',
    'set.MAIL_FROM': 'Absenderadresse', 'set.MAIL_FROMHelp': 'z. B. erp@firma.at — der Mailserver muss sie für diesen Rechner annehmen.',
    'set.RESEND_API_KEY': 'Resend-API-Schlüssel',
    'set.SELLER_NAME': 'Firmenname laut Firmenbuch', 'set.SELLER_ADDRESS': 'Anschrift', 'set.SELLER_ADDRESSHelp': 'Eine Zeile pro Adresszeile, z. B. Straße, PLZ Ort, Land.',
    'set.SELLER_VAT_ID': 'UID-Nummer', 'set.SELLER_VAT_IDHelp': 'z. B. ATU12345678 oder DE123456789',
    'set.SELLER_EMAIL': 'Antwortadresse auf Angeboten', 'set.SELLER_IBAN': 'IBAN', 'set.SELLER_BIC': 'BIC',
    'server.title': 'Server, DNS und Ablageort',
    'server.lead': 'Bevor der Stack startet, müssen diese Namen auf den Server zeigen — sonst kann Caddy keine HTTPS-Zertifikate holen.',
    'server.dns': 'DNS-Einträge beim Domain-Anbieter', 'server.dnsHelp': 'Für jeden Namen einen A-Eintrag (und bei IPv6 einen AAAA-Eintrag) auf die IP-Adresse des Servers.',
    'server.name': 'Name', 'server.type': 'Typ', 'server.target': 'Ziel', 'server.ip': 'IP-Adresse des Servers', 'server.copyAll': 'Alle Namen kopieren',
    'server.leadInternal': 'Bevor der Stack startet, müssen diese Namen im Firmennetz auf den Server zeigen.',
    'server.dnsInternal': 'Einträge im internen DNS', 'server.dnsInternalHelp': 'Im DNS-Server der Firma (Active Directory oder Router), nicht beim Domain-Anbieter. Ein Wildcard-Eintrag *.{d} und {d} selbst decken alle Module ab, auch später hinzugefügte.',
    'net.title': 'Erreichbarkeit',
    'net.public': 'Aus dem Internet erreichbar', 'net.publicHelp': 'Zertifikate kommen automatisch von Let’s Encrypt. Dafür müssen die Ports 80 und 443 aus dem Internet erreichbar sein.',
    'net.internal': 'Nur im Firmennetz', 'net.internalHelp': 'Von außen ist nichts erreichbar, kein Port wird ins Internet geöffnet. Von unterwegs kommt man über das VPN der Firma herein.',
    'net.tls': 'Woher das HTTPS-Zertifikat kommt',
    'net.tls.files': 'Eigenes Zertifikat der Firma', 'net.tls.filesHelp': 'Die IT legt ein Zertifikat für alle Namen (z. B. *.erp.firma.de) und den Schlüssel in den Ordner certs/ des Stacks.',
    'net.tls.internal': 'Caddy als eigene Zertifizierungsstelle', 'net.tls.internalHelp': 'Caddy erstellt beim ersten Start ein Stammzertifikat; die IT verteilt es einmal an alle Geräte (Gruppenrichtlinie). Gut ohne eigene Zertifizierungsstelle.',
    'net.bind': 'Interne IP-Adresse des Servers', 'net.bindHelp': 'Die Ports 80 und 443 werden nur auf dieser Adresse geöffnet. Leer: auf allen Adressen des Servers.',
    'net.noHttp': 'Reines HTTP ohne Zertifikat gibt es bewusst nicht: Anmeldung, installierbare App, Push und Kamera funktionieren nur über HTTPS.',
    'cert.title': 'Zertifikat',
    'cert.missing': 'Im Ordner liegt noch kein Zertifikat. Vor dem ersten Start ablegen:', 'cert.missingCert': 'Zertifikat für alle Namen oben, danach Zwischenzertifikate (PEM)', 'cert.missingKey': 'privater Schlüssel, unverschlüsselt (PEM)', 'cert.missingCa': 'optional: Stammzertifikat der Firma, damit die Prüfung am Ende über HTTPS klappt',
    'cert.ok': 'Das Zertifikat passt: alle Namen abgedeckt, der Schlüssel gehört dazu, noch mindestens 30 Tage gültig.',
    'cert.invalid': 'Das Zertifikat im Ordner passt nicht zu diesem Stack:',
    'cert.internal': 'Nach dem ersten Start liegt das Stammzertifikat unter {p}. Die IT verteilt es einmal an alle Geräte — wie, steht in der README des Stacks. Der Ordner kommt mit ins Backup, damit die Geräte nach einer Wiederherstellung weiter vertrauen.',
    'cert.local': '.local ist auch Multicast-DNS: Apple-Geräte, viele Linux-Rechner und Android fragen dann das lokale Netz statt des DNS-Servers und finden die Namen womöglich nicht. Besser ein Name unter einer Domain der Firma (erp.firma.de) oder unter .internal.',
    'server.size': 'Servergröße', 'server.sizeText': 'Richtwert: {gb} GB Arbeitsspeicher', 'server.sizeDetail': '{p} Prozesse, geschätzt {mb} MB im Betrieb. Dazu 2 vCPU und 20 GB SSD als Untergrenze. Details: docs/SERVER-SIZING.md.',
    'server.folder': 'Ablageort des Stacks', 'server.folderLabel': 'Ordner', 'server.folderHelp': 'Hier landen docker-compose.yml, .env (alle Schlüssel!), Caddyfile und README. Standard: {d}',
    'server.folder.missing': 'Der Ordner wird neu angelegt.', 'server.folder.empty': 'Der Ordner ist leer.',
    'server.folder.stack': 'Hier liegt schon ein Stack.', 'server.folder.other': 'Der Ordner ist nicht leer.', 'server.folder.file': 'Das ist eine Datei, kein Ordner.',
    'server.offline': 'Ohne Internet installieren', 'server.offlineHelp': 'Für einen Server, der keine Registry erreicht: Die Images (und das lokale Modell) kommen als Paket, das ein Rechner mit Internet packt und das per USB-Platte oder Freigabe mitkommt. Braucht eine Release-Version und ein Zertifikat ohne Internet (Firmennetz).',
    'launch.offline': 'Ohne Internet: Erst hier das Paket packen (dieser Rechner braucht dafür Internet und Docker), dann den Ordner bundle/ mit dem Stack-Ordner auf den Server bringen.', 'launch.bundleGo': 'Paket packen', 'launch.offlineThen': 'Auf dem Server, im Stack-Ordner:',
    'server.images': 'Woher die Programme kommen', 'server.imageVersion': 'Release-Version', 'server.imageVersionHelp': 'z. B. 1.0.0 — der Server lädt dann fertige Images und braucht nur Docker. Leer: Die Images werden auf dem Server aus diesem Repository gebaut (dafür braucht er das Repository).',
    'server.imagePrivate': 'Die Images sind privat. Auf dem Server einmal anmelden: docker login ghcr.io — mit einem GitHub-Token, das read:packages darf.',
    'server.imageRegistry': 'Registry', 'server.imageRegistryHelp': 'Nur ändern, wenn die Images woanders liegen. Standard: {d}',
    'server.imageDigests': 'Digest-Liste des Release', 'server.imageDigestsHelp': 'Pfad zur Datei images-<Version>.json aus dem CI-Lauf des Release. Dann läuft jedes Image genau in der Fassung, die das Release veröffentlicht hat — auch wenn jemand die Version später neu hochlädt. Beim erneuten Erzeugen bleibt die Festlegung erhalten, solange die Version gleich bleibt.',
    'generate.pinned': 'Alle Images sind auf die Digests von {v} festgelegt.',
    'err.offline': 'Ohne Internet braucht es eine Release-Version und ein Zertifikat, das ohne Internet auskommt (Firmennetz: eigenes Zertifikat oder Caddy als Zertifizierungsstelle).',
    'err.imageVersion': 'Eine Version wie 1.0.0 eingeben.', 'err.imageRegistry': 'Kleinbuchstaben, Form host/pfad, z. B. ghcr.io/gnadi/0815software.',
    'server.overwrite': 'Bestehende Dateien überschreiben', 'server.overwriteHelp': 'docker-compose.yml, Caddyfile, README und manifest.json werden neu erzeugt. Die Daten der Module (Docker-Volumes) bleiben unberührt.',
    'server.keep': 'Passwörter und Schlüssel behalten (empfohlen)', 'server.keepHelp': 'Übernimmt alle Werte aus der vorhandenen .env. Ausschalten meldet alle ab und macht gespeicherte Bankschlüssel unbrauchbar.',
    'server.keepOff': 'Achtung: Alle Schlüssel werden neu erzeugt. Laufende Sitzungen enden; ist die Bankanbindung eingerichtet, muss sie neu beantragt werden.',
    'generate.title': 'Alles bereit zum Erzeugen',
    'generate.lead': 'Prüfen Sie die Zusammenfassung. Mit einem Klick schreibt der Assistent den Stack in den Ordner.',
    'generate.customer': 'Kunde', 'generate.domain': 'Domain', 'generate.modules': 'Module', 'generate.services': 'Plattformdienste', 'generate.folder': 'Ordner', 'generate.open': 'Offene Angaben',
    'generate.none': 'keine', 'generate.go': 'Stack jetzt erzeugen', 'generate.regen': 'Erneut erzeugen',
    'generate.done': 'Der Stack ist erzeugt', 'generate.doneText': '{n} Dateien in {d}.',
    'generate.kept': '{k} Schlüssel übernommen, {f} neu erzeugt.',
    'generate.creds': 'Zugangsdaten', 'generate.credsHelp': 'Lokale Administrator-Zugänge der Module. Sie stehen auch in der .env. Bewahren Sie sie im Passwortmanager auf.',
    'generate.sso': '{v} melden Personen über die gemeinsame Benutzerverwaltung an (Organisation „{o}“). Die Passwörter oben bleiben der Notfallzugang.',
    'generate.module': 'Modul', 'generate.user': 'Benutzer', 'generate.password': 'Passwort',
    'generate.secretFile': 'Die .env enthält alle Schlüssel des Kunden. Nicht in Git einchecken und getrennt von den Daten sichern.',
    'backup.title': 'Backups einrichten',
    'backup.lead': 'Jede Nacht werden alle Datenbanken verschlüsselt gesichert — an einen oder mehrere Orte. Zwei Orte sind besser als einer (z. B. NAS im Büro und ein Cloud-Speicher).',
    'backup.targets': 'Sicherungsziele', 'backup.noTargets': 'Noch kein Ziel. Ohne Ziel sichert der Stack nur lokal und meldet jede Nacht einen Fehler.',
    'backup.add': 'Ziel hinzufügen',
    'backup.kind.dir': 'NAS-Freigabe oder USB-Platte', 'backup.kind.dirDesc': 'Ein auf dem Server eingebundener Ordner (SMB/NFS).',
    'backup.kind.sftp': 'NAS oder Server per SFTP', 'backup.kind.sftpDesc': 'Über SSH mit Schlüssel — z. B. Synology, QNAP, eigener Server.',
    'backup.kind.s3': 'Cloud-Speicher (S3)', 'backup.kind.s3Desc': 'Hetzner, Wasabi, IONOS, AWS, MinIO …',
    'backup.dir.path': 'Ordner auf der eingebundenen Freigabe', 'backup.dir.help': 'Die Freigabe zuerst einbinden, z. B. in /etc/fstab: //nas.local/backup /mnt/nas cifs …',
    'backup.sftp.host': 'Host-Name oder IP', 'backup.sftp.user': 'Benutzer', 'backup.sftp.port': 'SSH-Port', 'backup.sftp.path': 'Ordner auf dem NAS', 'backup.sftp.key': 'Privater Schlüssel (Datei)', 'backup.sftp.keyHelp': 'Leer = der Standardschlüssel unter ~/.ssh',
    'backup.s3.bucket': 'Bucket', 'backup.s3.prefix': 'Ordner im Bucket', 'backup.s3.endpoint': 'Endpoint-URL', 'backup.s3.endpointHelp': 'Leer = AWS. Hetzner z. B. https://fsn1.your-objectstorage.com',
    'backup.s3.region': 'Region', 'backup.s3.key': 'Access Key ID', 'backup.s3.secret': 'Secret Access Key', 'backup.s3.shared': 'Die S3-Zugangsdaten gelten für alle S3-Ziele dieses Stacks.',
    'backup.addTarget': 'Ziel übernehmen', 'backup.cancel': 'Abbrechen',
    'backup.pass': 'Backup-Passphrase', 'backup.passText': 'Jedes Backup ist damit verschlüsselt. Ohne sie lässt sich kein Backup öffnen — von niemandem. Bewahren Sie sie außerhalb des Servers auf (Passwortmanager, Tresor).',
    'backup.passSaved': 'Ich habe die Passphrase sicher außerhalb des Servers aufbewahrt.',
    'backup.alerts': 'Benachrichtigungen', 'backup.alert': 'URL, die bei einem Fehler aufgerufen wird', 'backup.heartbeat': 'URL, die nach jedem erfolgreichen Backup aufgerufen wird', 'backup.heartbeatHelp': 'z. B. ein Healthchecks.io-Link — meldet sich, wenn das Backup ausbleibt.',
    'backup.keep': 'Aufbewahrung', 'backup.keep.daily': 'Tage', 'backup.keep.weekly': 'Wochen', 'backup.keep.monthly': 'Monate', 'backup.keep.local': 'Lokale Schnappschüsse',
    'backup.save': 'Speichern', 'backup.saved': 'Gespeichert', 'backup.test': 'Ziele testen',
    'backup.cron': 'Nächtlicher Lauf', 'backup.cronText': 'Auf dem Server als Cron-Job eintragen (crontab -e):',
    'launch.title': 'Prüfen und starten',
    'launch.lead': 'Zuerst ein Probelauf ohne Docker, dann der echte Start. Jeder Schritt zeigt seine Ausgabe live.',
    'launch.install': '1 · Abhängigkeiten installieren', 'launch.installText': 'Der Probelauf startet die Module direkt aus dem Quellcode. Dafür braucht jedes Paket seine Abhängigkeiten (npm ci).',
    'launch.installMissing': '{n} von {t} Paketen sind noch nicht installiert.', 'launch.installOk': 'Alle {t} Pakete sind installiert.',
    'launch.installGo': 'Installieren',
    'launch.smoke': '2 · Probelauf', 'launch.smokeText': 'Startet genau diesen Stack lokal im Produktionsmodus und prüft: Alle Module und Dienste antworten, die Anmeldung funktioniert, jedes Modul läuft auch allein, Sicherheitsheader sind gesetzt und die .env ist vollständig. Dauert 10–30 Sekunden.',
    'launch.smokeGo': 'Probelauf starten',
    'launch.docker': '3 · Starten', 'launch.dockerText': 'Startet den Stack mit Docker Compose. Vorher müssen die DNS-Einträge auf diesen Rechner zeigen.',
    'launch.dockerGo': 'Stack starten', 'launch.dockerPs': 'Status anzeigen',
    'launch.noDocker': 'Auf diesem Rechner ist kein Docker. Kopieren Sie den Ordner auf den Server (zusammen mit diesem Repository) und führen Sie dort aus:',
    'launch.urls': 'Die Module des Kunden', 'launch.urlsText': 'Sobald der Stack läuft und DNS stimmt, sind die Module hier erreichbar:',
    'welcome.container': 'Läuft als Container (Version {v}) — auf diesem Rechner wird nur Docker gebraucht.',
    'welcome.mounted': 'Stacks landen im eingebundenen Ordner: {v}',
    'server.imageFixed': 'Der Assistent läuft als Container und hat kein Repository zum Bauen: Der Stack verwendet die fertigen Images. Standard ist seine eigene Version {v}.',
    'backup.containerNote': 'Im Container kann der Assistent die Ziele nicht testen. Auf dem Server läuft das Backup über backup.sh im Stack-Ordner: Es startet dieses Image als kurzen Job und braucht nur Docker. Mit ./backup.sh check prüfen Sie dort die Ziele.',
    'backup.cronScript': 'Auf dem Server in die Crontab von root eintragen (sudo crontab -e), mit dem Pfad, unter dem der Stack-Ordner dort liegt:',
    'launch.containerLead': 'Der Assistent hat bewusst keinen Zugriff auf Docker — sonst hätte er die Kontrolle über den ganzen Rechner. Starten Sie den Stack mit diesen Befehlen; den Status prüft der Assistent danach über das Internet, so wie ihn auch ein Browser sieht.',
    'launch.run': 'Stack starten', 'launch.runText': 'Auf dem Rechner, auf dem der Stack laufen soll, im Terminal (PowerShell unter Windows):',
    'launch.status': 'Status prüfen', 'launch.statusText': 'Fragt bei jedem Modul /api/health über seine öffentliche Adresse ab — klappt, sobald DNS stimmt, Caddy ein Zertifikat hat und der Container läuft.',
    'launch.statusGo': 'Jetzt prüfen', 'launch.statusOk': 'antwortet', 'launch.statusBad': 'antwortet nicht ({v})',
    'job.running': 'Läuft …', 'job.ok': 'Erfolgreich abgeschlossen', 'job.failed': 'Fehlgeschlagen (Code {c})', 'job.again': 'Erneut ausführen',
    'nav.needValid': 'Bitte die markierten Felder prüfen.', 'nav.needModules': 'Mindestens ein Modul auswählen.', 'nav.needGenerate': 'Erst den Stack erzeugen.', 'nav.needOverwrite': 'Bestätigen, dass der Ordner überschrieben werden darf.',
    'sum.title': 'Ihr Stack', 'sum.empty': 'Noch nichts ausgewählt.', 'sum.modules': 'Module', 'sum.services': 'Plattformdienste', 'sum.domain': 'Domain', 'sum.memory': 'Arbeitsspeicher (Richtwert)', 'sum.open': 'Offene Firmendaten',
    'err.customer': 'Nur Kleinbuchstaben, Ziffern und Bindestriche; muss mit Buchstabe oder Ziffer beginnen.',
    'err.domain': 'Bitte eine Domain wie „erp.beispiel.at“ eingeben.',
    'err.org': 'Nur Kleinbuchstaben, Ziffern und Bindestriche.',
    'err.acmeEmail': 'Bitte eine gültige E-Mail-Adresse eingeben.',
    'err.tls': 'Bitte wählen, woher das Zertifikat kommt.', 'err.network': 'Diese Domain gibt es nur in einem internen Netz — kein öffentliches Zertifikat möglich. „Nur im Firmennetz“ wählen oder eine Domain der Firma verwenden.', 'err.bind': 'Bitte eine IPv4-Adresse wie 10.0.0.5 eingeben.',
    'err.modules': 'Bitte mindestens ein Modul auswählen.',
    'err.connection': 'Keine Verbindung zum Assistenten. Läuft „node deploy/setup.mjs“ noch?',
    'err.token': 'Der Zugangsschlüssel fehlt. Öffnen Sie den Link, den der Assistent im Terminal ausgegeben hat.',
  },
  en: {
    brand: 'Setup', language: 'Language',
    'step.welcome': 'Welcome', 'step.customer': 'Customer & domain', 'step.modules': 'Modules', 'step.platform': 'Platform',
    'step.company': 'Company details', 'step.server': 'Server & DNS', 'step.generate': 'Generate', 'step.backup': 'Backups', 'step.launch': 'Check & start',
    back: 'Back', next: 'Next', copy: 'Copy', copied: 'Copied', show: 'Show', hide: 'Hide', optional: '(optional)', remove: 'Remove',
    'welcome.title': 'Set up a customer stack',
    'welcome.lead': 'This assistant walks you through the setup: pick the modules, enter the company details, choose the domain and the backups — and at the end everything runs. Every decision is explained; nothing is written before you confirm in the “Generate” step.',
    'welcome.how': 'How it works',
    'welcome.how1': 'You pick the modules the customer licensed. The Platform Services they need come along automatically.',
    'welcome.how2': 'You enter the domain and company details. Every password and key is generated fresh and securely.',
    'welcome.how3': 'The assistant writes the finished stack (Docker Compose, Caddy, .env) into a folder and sets up backups.',
    'welcome.how4': 'A trial run checks everything without Docker; then you start the stack with one click or on the server.',
    'welcome.how4c': 'You start the stack with one copied command; the assistant then checks that every module answers.',
    'welcome.system': 'Your system',
    'welcome.node': 'Node.js {v}', 'welcome.nodeOld': 'Node.js {v} — please update to version 22 or newer',
    'welcome.docker': 'Docker Compose found ({v})', 'welcome.noDocker': 'Docker not found — only needed to start the stack on this machine. Generating, checking and backups work without it.',
    'welcome.os': 'Operating system: {v}',
    'welcome.start': 'Set up a new stack', 'welcome.existing': 'Existing stacks', 'welcome.existingHelp': 'Change a stack you already generated, e.g. because a module is added. Every password and key is kept.',
    'welcome.edit': 'Edit', 'welcome.generated': 'generated {v}',
    'customer.title': 'Who is the stack for?',
    'customer.lead': 'A stack belongs to exactly one customer: its own databases, its own keys, its own domain.',
    'customer.company': 'Company name', 'customer.companyHelp': 'Only used to suggest the short name and the invoice details.',
    'customer.slug': 'Short name', 'customer.slugHelp': 'Names the stack and its folder. Lowercase letters, digits and dashes only, e.g. “blaustern”.',
    'customer.domain': 'Domain', 'customer.domainHelp': 'The customer reaches everything under this domain. Each module gets a subdomain of its own, e.g. invoicing.{d}.',
    'customer.language': 'The company’s language', 'customer.languageHelp': 'What the stack writes by itself is in this language: notifications, mails, documents. On the screens everybody chooses their own.', 'generate.language': 'Language',
    'customer.acme': 'Email for certificates', 'customer.acmeHelp': 'Let’s Encrypt writes here when an HTTPS certificate has a problem. An address of yours, not the customer’s.',
    'customer.owner': 'First owner’s sign-in', 'customer.ownerHelp': 'The customer signs in with this address the first time and adds everyone else. Default: admin@{d}. Nothing is sent to it.',
    'generate.owner': 'First sign-in', 'generate.ownerHelp': 'Identity management creates this owner on its first start — a live stack has no demo accounts. Sign in to a module with it, change the password and add everyone else.',
    'customer.advanced': 'Advanced', 'customer.org': 'Organization in identity management', 'customer.orgHelp': 'Default: the short name. Only change it if the customer already has a different organization.',
    'modules.title': 'Which modules does the customer have?',
    'modules.lead': 'Each module is an application of its own. Pick what is licensed — adding more later is always possible.',
    'modules.search': 'Search …', 'modules.all': 'All', 'modules.none': 'None', 'modules.count': '{n} selected',
    'tag.sso': 'Shared sign-in', 'tag.ownLogin': 'Own sign-in', 'tag.app': 'Installable app', 'tag.reports': 'Publishes report data', 'tag.source': 'Reports on other modules',
    'platform.title': 'What runs alongside',
    'platform.lead': 'The modules use shared Platform Services — sign-in, notifications, audit log and more. Only the services your selection actually needs are added.',
    'platform.services': 'Platform Services ({n})', 'platform.neededBy': 'needed by', 'platform.allExtra': 'included on request',
    'platform.ticker': 'Ticker', 'platform.tickerText': 'A small sidecar regularly triggers scheduled work (reminders, payment matching …) in: {v}.',
    'platform.bridges': 'Connections between modules', 'platform.bridgesText': 'These modules work together directly because both are in the stack:',
    'platform.options': 'Options',
    'platform.allServices': 'Start every Platform Service', 'platform.allServicesHelp': 'Useful when more modules are coming soon. Costs a little more memory.',
    'platform.source': 'Data source for reporting', 'platform.sourceNone': 'Its own data (standalone)', 'platform.sourceHelp': 'The Reporting Suite can read another module’s database, read-only. Without a choice it works on its own data.',
    'platform.sourceViews': '{n} publishes report views — reporting sees only those, never the internal tables.',
    'platform.mail': 'Sending email', 'platform.mail.none': 'None — notifications stay in the log', 'platform.mail.smtp': 'Your own mail server (SMTP, e.g. Exchange)', 'platform.mail.resend': 'Resend (sending service on the internet)',
    'platform.mailHelp': 'For invitations, approvals and reminders. In the company network your own mail server is the way that needs no internet. Server and sender go in the next step.',
    'platform.ai': 'AI on this server', 'platform.aiNone': 'None — AI only from vendors you approve in PS-04', 'platform.aiHelp': 'The model runs on your server: no cost per request, and no text leaves the house. It needs the memory shown on top and is downloaded on first start. Without a graphics card an answer takes seconds to minutes — fine for agents at night, slow in a conversation.',
    'platform.aiModel': '{id} — class {tier}, {gb} GB memory, {dl} GB download', 'platform.aiGpu': 'Use the NVIDIA graphics card', 'platform.aiGpuHelp': 'Only if the server has one and the NVIDIA container toolkit is installed.',
    'platform.browsers': 'Browsers for AI agents at once: {n}', 'platform.browsersHelp': 'Each browser needs about 400 MB of memory. Two are enough for most businesses.',
    'platform.ebics': 'Banking (PS-12) is included', 'platform.ebicsText': 'The EBICS_KEY_SECRET protects the bank keys. If it is lost, the bank connection must be applied for again (INI letter, days without payments). The assistant keeps it automatically on later changes — and backups include it.',
    'company.title': 'The customer’s company details',
    'company.lead': 'These details are printed on invoices and offers. They go straight into the configuration — no file editing afterwards.',
    'company.none': 'This selection needs no company details.',
    'company.missing': '{n} detail(s) still missing. You can continue and add them later — the trial run will report them, and invoices would show “FILL-ME-IN”.',
    'set.SMTP_HOST': 'Mail server', 'set.SMTP_HOSTHelp': 'Name or address in the company network, e.g. mail.company.internal',
    'set.SMTP_SECURE': 'Encryption', 'set.SMTP_SECUREHelp': 'starttls (port 587), tls (port 465) or none (internal relays only, needs SMTP_ALLOW_PLAINTEXT=true)',
    'set.SMTP_PORT': 'Port', 'set.SMTP_PORTHelp': 'Blank: 587, 465 or 25 depending on encryption.',
    'set.SMTP_USER': 'Mail server user', 'set.SMTP_PASSWORD': 'Mail server password', 'set.SMTP_PASSWORDHelp': 'Blank when the server accepts this machine without signing in.',
    'set.SMTP_ALLOW_PLAINTEXT': 'Allow unencrypted', 'set.SMTP_ALLOW_PLAINTEXTHelp': 'Only "true" with encryption none.',
    'set.SMTP_CA_FILE': 'Company CA certificate', 'set.SMTP_CA_FILEHelp': 'e.g. /certs/ca.crt — the file goes into the stack\'s certs/mail folder as ca.crt.',
    'set.MAIL_FROM': 'Sender address', 'set.MAIL_FROMHelp': 'e.g. erp@company.com — the mail server must accept it from this machine.',
    'set.RESEND_API_KEY': 'Resend API key',
    'set.SELLER_NAME': 'Registered company name', 'set.SELLER_ADDRESS': 'Address', 'set.SELLER_ADDRESSHelp': 'One line per address line, e.g. street, postcode and city, country.',
    'set.SELLER_VAT_ID': 'VAT ID', 'set.SELLER_VAT_IDHelp': 'e.g. ATU12345678 or DE123456789',
    'set.SELLER_EMAIL': 'Reply-to address on offers', 'set.SELLER_IBAN': 'IBAN', 'set.SELLER_BIC': 'BIC',
    'server.title': 'Server, DNS and location',
    'server.lead': 'Before the stack starts, these names must point at the server — otherwise Caddy cannot obtain HTTPS certificates.',
    'server.dns': 'DNS records at the domain provider', 'server.dnsHelp': 'One A record (and an AAAA record for IPv6) per name, pointing at the server’s IP address.',
    'server.leadInternal': 'Before the stack starts, these names must point at the server inside the company network.',
    'server.dnsInternal': 'Records in the internal DNS', 'server.dnsInternalHelp': 'In the company’s DNS server (Active Directory or the router), not at the domain provider. One wildcard record *.{d} plus {d} itself covers every module, also those added later.',
    'net.title': 'Where it is reached from',
    'net.public': 'From the internet', 'net.publicHelp': 'Certificates come from Let’s Encrypt automatically. Ports 80 and 443 must be reachable from the internet for that.',
    'net.internal': 'The company network only', 'net.internalHelp': 'Nothing is reachable from outside, no port is opened to the internet. From elsewhere, people come in through the company’s VPN.',
    'net.tls': 'Where the HTTPS certificate comes from',
    'net.tls.files': 'The company’s own certificate', 'net.tls.filesHelp': 'The IT puts a certificate for every name (e.g. *.erp.firma.de) and its key into the stack’s certs/ folder.',
    'net.tls.internal': 'Caddy as its own certificate authority', 'net.tls.internalHelp': 'Caddy creates a root certificate on its first start; the IT hands it to every device once (Group Policy). Good where there is no company authority.',
    'net.bind': 'The server’s internal IP address', 'net.bindHelp': 'Ports 80 and 443 are opened on this address only. Empty: on every address of the server.',
    'net.noHttp': 'Plain HTTP without a certificate is deliberately not offered: sign-in, the installable app, push and the camera only work over HTTPS.',
    'cert.title': 'Certificate',
    'cert.missing': 'There is no certificate in the folder yet. Put it there before the first start:', 'cert.missingCert': 'certificate for every name above, followed by intermediates (PEM)', 'cert.missingKey': 'private key, unencrypted (PEM)', 'cert.missingCa': 'optional: the company’s root, so the check at the end works over HTTPS',
    'cert.ok': 'The certificate fits: every name covered, the key belongs to it, valid for at least 30 more days.',
    'cert.invalid': 'The certificate in the folder does not fit this stack:',
    'cert.internal': 'After the first start the root certificate is at {p}. The IT hands it to every device once — how is in the stack’s README. The folder goes into every backup, so devices keep trusting the stack after a restore.',
    'cert.local': '.local is also multicast DNS: Apple devices, many Linux desktops and Android then ask the local network instead of the DNS server and may not find these names. A name under a domain of the company (erp.firma.de), or under .internal, is better.',
    'server.name': 'Name', 'server.type': 'Type', 'server.target': 'Target', 'server.ip': 'IP address of the server', 'server.copyAll': 'Copy all names',
    'server.size': 'Server size', 'server.sizeText': 'Guideline: {gb} GB of memory', 'server.sizeDetail': '{p} processes, an estimated {mb} MB in operation. Plus 2 vCPU and 20 GB SSD as a floor. Details: docs/SERVER-SIZING.md.',
    'server.folder': 'Where the stack goes', 'server.folderLabel': 'Folder', 'server.folderHelp': 'docker-compose.yml, .env (every key!), Caddyfile and README land here. Default: {d}',
    'server.folder.missing': 'The folder will be created.', 'server.folder.empty': 'The folder is empty.',
    'server.folder.stack': 'A stack already lives here.', 'server.folder.other': 'The folder is not empty.', 'server.folder.file': 'That is a file, not a folder.',
    'server.offline': 'Install without internet', 'server.offlineHelp': 'For a server that reaches no registry: the images (and the local model) come as a bundle, packed on a machine with internet and carried over on a USB disk or file share. Needs a release version and a certificate without internet (company network).',
    'launch.offline': 'Without internet: pack the bundle here first (this machine needs internet and Docker for it), then bring the bundle/ folder with the stack folder to the server.', 'launch.bundleGo': 'Pack the bundle', 'launch.offlineThen': 'On the server, in the stack folder:',
    'server.images': 'Where the programs come from', 'server.imageVersion': 'Release version', 'server.imageVersionHelp': 'e.g. 1.0.0 — the server then pulls ready-made images and needs nothing but Docker. Empty: the images are built on the server from this repository (which it then needs).',
    'server.imagePrivate': 'The images are private. Sign in on the server once: docker login ghcr.io — with a GitHub token allowed read:packages.',
    'server.imageRegistry': 'Registry', 'server.imageRegistryHelp': 'Only change this if the images live elsewhere. Default: {d}',
    'server.imageDigests': 'Release digest list', 'server.imageDigestsHelp': 'Path to the images-<version>.json from the release’s CI run. Every image then runs exactly as that release published it — even if someone pushes the version again later. Re-generating keeps the pins while the version stays the same.',
    'generate.pinned': 'Every image is pinned to the {v} digests.',
    'err.offline': 'Without internet it needs a release version and a certificate that needs no internet (company network: your own certificate or Caddy as authority).',
    'err.imageVersion': 'Enter a version like 1.0.0.', 'err.imageRegistry': 'Lowercase, host/path, e.g. ghcr.io/gnadi/0815software.',
    'server.overwrite': 'Overwrite existing files', 'server.overwriteHelp': 'docker-compose.yml, Caddyfile, README and manifest.json are regenerated. The modules’ data (Docker volumes) is untouched.',
    'server.keep': 'Keep passwords and keys (recommended)', 'server.keepHelp': 'Carries every value over from the existing .env. Turning it off signs everyone out and makes stored bank keys unusable.',
    'server.keepOff': 'Careful: every key is generated anew. Running sessions end; if banking is set up, it must be applied for again.',
    'generate.title': 'Ready to generate',
    'generate.lead': 'Check the summary. One click and the assistant writes the stack into the folder.',
    'generate.customer': 'Customer', 'generate.domain': 'Domain', 'generate.modules': 'Modules', 'generate.services': 'Platform Services', 'generate.folder': 'Folder', 'generate.open': 'Missing details',
    'generate.none': 'none', 'generate.go': 'Generate the stack', 'generate.regen': 'Generate again',
    'generate.done': 'The stack is generated', 'generate.doneText': '{n} files in {d}.',
    'generate.kept': '{k} keys carried over, {f} generated fresh.',
    'generate.creds': 'Credentials', 'generate.credsHelp': 'The modules’ local administrator accounts. They are in .env too. Keep them in a password manager.',
    'generate.sso': '{v} sign people in through shared identity management (organization “{o}”). The passwords above stay the break-glass access.',
    'generate.module': 'Module', 'generate.user': 'User', 'generate.password': 'Password',
    'generate.secretFile': '.env holds every key of the customer. Never commit it to Git, and back it up separately from the data.',
    'backup.title': 'Set up backups',
    'backup.lead': 'Every night all databases are backed up, encrypted — to one or more places. Two places are better than one (e.g. the office NAS and cloud storage).',
    'backup.targets': 'Backup targets', 'backup.noTargets': 'No target yet. Without one the stack only snapshots locally and reports an error every night.',
    'backup.add': 'Add a target',
    'backup.kind.dir': 'NAS share or USB disk', 'backup.kind.dirDesc': 'A folder mounted on the server (SMB/NFS).',
    'backup.kind.sftp': 'NAS or server via SFTP', 'backup.kind.sftpDesc': 'Over SSH with a key — e.g. Synology, QNAP, your own server.',
    'backup.kind.s3': 'Cloud storage (S3)', 'backup.kind.s3Desc': 'Hetzner, Wasabi, IONOS, AWS, MinIO …',
    'backup.dir.path': 'Folder on the mounted share', 'backup.dir.help': 'Mount the share first, e.g. in /etc/fstab: //nas.local/backup /mnt/nas cifs …',
    'backup.sftp.host': 'Host name or IP', 'backup.sftp.user': 'User', 'backup.sftp.port': 'SSH port', 'backup.sftp.path': 'Folder on the NAS', 'backup.sftp.key': 'Private key (file)', 'backup.sftp.keyHelp': 'Empty = the default key in ~/.ssh',
    'backup.s3.bucket': 'Bucket', 'backup.s3.prefix': 'Folder in the bucket', 'backup.s3.endpoint': 'Endpoint URL', 'backup.s3.endpointHelp': 'Empty = AWS. Hetzner e.g. https://fsn1.your-objectstorage.com',
    'backup.s3.region': 'Region', 'backup.s3.key': 'Access key ID', 'backup.s3.secret': 'Secret access key', 'backup.s3.shared': 'The S3 credentials apply to every S3 target of this stack.',
    'backup.addTarget': 'Add target', 'backup.cancel': 'Cancel',
    'backup.pass': 'Backup passphrase', 'backup.passText': 'Every backup is encrypted with it. Without it no backup can be opened — by anyone. Keep it outside the server (password manager, safe).',
    'backup.passSaved': 'I have stored the passphrase safely outside the server.',
    'backup.alerts': 'Notifications', 'backup.alert': 'URL called when a backup fails', 'backup.heartbeat': 'URL called after every successful backup', 'backup.heartbeatHelp': 'e.g. a Healthchecks.io link — it alerts you when a backup does not happen.',
    'backup.keep': 'Retention', 'backup.keep.daily': 'Days', 'backup.keep.weekly': 'Weeks', 'backup.keep.monthly': 'Months', 'backup.keep.local': 'Local snapshots',
    'backup.save': 'Save', 'backup.saved': 'Saved', 'backup.test': 'Test targets',
    'backup.cron': 'Nightly run', 'backup.cronText': 'Add as a cron job on the server (crontab -e):',
    'launch.title': 'Check and start',
    'launch.lead': 'First a trial run without Docker, then the real start. Each step shows its output live.',
    'launch.install': '1 · Install dependencies', 'launch.installText': 'The trial run starts the modules straight from source. Each package needs its dependencies for that (npm ci).',
    'launch.installMissing': '{n} of {t} packages are not installed yet.', 'launch.installOk': 'All {t} packages are installed.',
    'launch.installGo': 'Install',
    'launch.smoke': '2 · Trial run', 'launch.smokeText': 'Starts exactly this stack locally in production mode and checks: every module and service answers, sign-in works, each module also runs alone, security headers are set and .env is complete. Takes 10–30 seconds.',
    'launch.smokeGo': 'Start trial run',
    'launch.docker': '3 · Start', 'launch.dockerText': 'Starts the stack with Docker Compose. The DNS records must point at this machine first.',
    'launch.dockerGo': 'Start the stack', 'launch.dockerPs': 'Show status',
    'launch.noDocker': 'There is no Docker on this machine. Copy the folder to the server (together with this repository) and run there:',
    'launch.urls': 'The customer’s modules', 'launch.urlsText': 'Once the stack runs and DNS is right, the modules are here:',
    'welcome.container': 'Running as a container (version {v}) — this machine needs nothing but Docker.',
    'welcome.mounted': 'Stacks go into the mounted folder: {v}',
    'server.imageFixed': 'The assistant runs as a container and has no repository to build from: the stack uses the release images. The default is its own version {v}.',
    'backup.containerNote': 'In the container the assistant cannot test the targets. On the server, backups run through backup.sh in the stack folder: it starts this image as a short job and needs nothing but Docker. Run ./backup.sh check there to test the targets.',
    'backup.cronScript': 'Add to root’s crontab on the server (sudo crontab -e), with the path the stack folder has there:',
    'launch.containerLead': 'The assistant has no access to Docker on purpose — that would be control of the whole machine. Start the stack with these commands; the assistant then checks its status over the internet, as a browser sees it.',
    'launch.run': 'Start the stack', 'launch.runText': 'On the machine the stack is to run on, in a terminal (PowerShell on Windows):',
    'launch.status': 'Check status', 'launch.statusText': 'Asks each module for /api/health at its public address — works once DNS is right, Caddy has a certificate and the container runs.',
    'launch.statusGo': 'Check now', 'launch.statusOk': 'answers', 'launch.statusBad': 'does not answer ({v})',
    'job.running': 'Running …', 'job.ok': 'Finished successfully', 'job.failed': 'Failed (code {c})', 'job.again': 'Run again',
    'nav.needValid': 'Please check the marked fields.', 'nav.needModules': 'Select at least one module.', 'nav.needGenerate': 'Generate the stack first.', 'nav.needOverwrite': 'Confirm that the folder may be overwritten.',
    'sum.title': 'Your stack', 'sum.empty': 'Nothing selected yet.', 'sum.modules': 'Modules', 'sum.services': 'Platform Services', 'sum.domain': 'Domain', 'sum.memory': 'Memory (guideline)', 'sum.open': 'Missing company details',
    'err.customer': 'Lowercase letters, digits and dashes only; must start with a letter or digit.',
    'err.domain': 'Please enter a domain like “erp.example.com”.',
    'err.org': 'Lowercase letters, digits and dashes only.',
    'err.acmeEmail': 'Please enter a valid email address.',
    'err.tls': 'Please choose where the certificate comes from.', 'err.network': 'This domain exists only inside a network — no public certificate is possible. Choose “The company network only”, or use a domain of the company.', 'err.bind': 'Please enter an IPv4 address such as 10.0.0.5.',
    'err.modules': 'Please select at least one module.',
    'err.connection': 'No connection to the assistant. Is “node deploy/setup.mjs” still running?',
    'err.token': 'The access key is missing. Open the link the assistant printed in the terminal.',
  },
};

// ── State ────────────────────────────────────────────────────────────────────

const STORE = 'setup-state-v1';
const assistantLanguage = () => ((navigator.language || 'de').toLowerCase().startsWith('de') ? 'de' : 'en');
// The company's language starts as the assistant's: whoever sets a stack up in German mostly does it for one that writes German.
const blankForm = () => ({ network: 'public', tls: '', bind: '', company: '', customer: '', domain: '', acmeEmail: '', ownerEmail: '', org: '', modules: [], sourceDb: '', browsers: 2, allServices: false, localModel: '', localModelGpu: false, mail: 'none', language: assistantLanguage(), offline: false, imageVersion: '', imageRegistry: '', imageDigests: '', out: '' });

const S = {
  lang: assistantLanguage(),
  token: '',
  step: 'welcome',
  form: blankForm(),
  settings: {},
  customerTouched: false,
  overwrite: false,
  keepSecrets: true,
  result: null,
  stackDir: null,
  passSaved: false,
  ip: '',
  jobs: {},
};
let CAT = null;
let PREVIEW = null;
let BACKUP = null;

function save() {
  const { jobs, ...rest } = S;
  sessionStorage.setItem(STORE, JSON.stringify(rest));
}
function restore() {
  try {
    Object.assign(S, JSON.parse(sessionStorage.getItem(STORE) || '{}'));
  } catch { /* a broken entry is ignored */ }
  S.jobs = {};
}

const t = (key, vars = {}) => (T[S.lang][key] ?? T.en[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? ''));
const tl = (obj) => (obj ? obj[S.lang] || obj.en || '' : '');
/** A path inside the container as the operator's own machine names it (SETUP_HOST_DIR), so commands can be pasted. */
const hostPath = (p) => {
  const env = CAT?.environment;
  if (!p || !env?.container || !env.hostDir || !p.startsWith(env.defaultsDir)) return p;
  const sep = env.hostDir.includes('\\') ? '\\' : '/';
  return env.hostDir.replace(/[\\/]$/, '') + p.slice(env.defaultsDir.length).split('/').join(sep);
};

// ── DOM helpers ──────────────────────────────────────────────────────────────

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    // Through the CSSOM, not the attribute: the page's CSP allows no inline style attributes.
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}
const $ = (sel) => document.querySelector(sel);

function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.hidden = true), 1800);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = h('textarea', { style: 'position:fixed;opacity:0' }, text);
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast(t('copied'));
}
const copyBtn = (text, label = t('copy')) => h('button', { class: 'btn small', type: 'button', onclick: () => copyText(typeof text === 'function' ? text() : text) }, label);

// ── API ──────────────────────────────────────────────────────────────────────

async function api(path, body) {
  let res;
  try {
    res = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'X-Setup-Token': S.token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error(t('err.connection'));
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) throw new Error(t('err.token'));
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { data });
  return data;
}

let previewTimer = null;
let previewSeq = 0;
function schedulePreview(delay = 250) {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(runPreview, delay);
}
async function runPreview() {
  const seq = ++previewSeq;
  try {
    const p = await api('/api/preview', { form: formForServer() });
    if (seq !== previewSeq) return;
    PREVIEW = p;
  } catch (err) {
    PREVIEW = { ok: false, errors: [{ field: null, message: err.message }] };
  }
  refresh();
}
function formForServer() {
  const { company, ...form } = S.form;
  return form;
}

// ── Steps ────────────────────────────────────────────────────────────────────

const errorsFor = (field) => (PREVIEW?.errors ?? []).filter((e) => e.field === field);
const fieldOk = (...fields) => fields.every((f) => errorsFor(f).length === 0);
const missingSettings = () => (PREVIEW?.ok ? PREVIEW.plan.settings.filter((s) => s.name !== 'ACME_EMAIL' && s.required && !String(S.settings[s.name] ?? '').trim()) : []);
const folderNeedsConfirm = () => PREVIEW?.ok && ['stack', 'other'].includes(PREVIEW.plan.folder) && !S.overwrite;

const STEPS = [
  { id: 'welcome', render: renderWelcome, ready: () => null },
  { id: 'customer', render: renderCustomer, ready: () => (S.form.customer && S.form.domain && fieldOk('customer', 'domain', 'acmeEmail', 'ownerEmail', 'org') ? null : t('nav.needValid')) },
  { id: 'modules', render: renderModules, ready: () => (S.form.modules.length > 0 && fieldOk('modules') ? null : t('nav.needModules')) },
  { id: 'platform', render: renderPlatform, ready: () => (PREVIEW?.ok ? null : t('nav.needValid')) },
  { id: 'company', render: renderCompany, ready: () => (PREVIEW?.ok ? null : t('nav.needValid')) },
  { id: 'server', render: renderServer, ready: () => (!PREVIEW?.ok || PREVIEW.plan.folder === 'file' || !fieldOk('imageVersion', 'imageRegistry', 'imageDigests', 'offline', 'network', 'tls', 'bind') || PREVIEW.plan.certificate?.state === 'invalid' ? t('nav.needValid') : folderNeedsConfirm() ? t('nav.needOverwrite') : null) },
  { id: 'generate', render: renderGenerate, ready: () => (S.result ? null : t('nav.needGenerate')) },
  { id: 'backup', render: renderBackup, ready: () => null },
  { id: 'launch', render: renderLaunch, ready: () => null },
];
const stepIndex = (id) => STEPS.findIndex((s) => s.id === id);

/** A step can be opened when every step before it is complete — and the later ones only once a stack exists. */
function reachable(i) {
  if (STEPS[i].id === 'backup' || STEPS[i].id === 'launch') return !!S.stackDir;
  for (let j = 0; j < i; j += 1) if (STEPS[j].ready()) return false;
  return true;
}

let dynamic = [];
function go(id) {
  S.step = id;
  save();
  dynamic = [];
  const content = $('#content');
  content.replaceChildren();
  STEPS[stepIndex(id)].render(content);
  content.focus({ preventScroll: true });
  window.scrollTo(0, 0);
  refresh();
}

/** Re-render what depends on the preview, without rebuilding the inputs (focus stays put). */
function refresh() {
  for (const fn of dynamic) fn();
  document.querySelectorAll('[data-field]').forEach((el) => {
    const field = el.dataset.field;
    const errs = errorsFor(field);
    el.classList.toggle('invalid', errs.length > 0 && el.dataset.touched === '1');
    const slot = el.querySelector('.error');
    if (slot) slot.textContent = errs.length > 0 && el.dataset.touched === '1' ? (T[S.lang][`err.${field}`] ?? errs[0].message) : '';
  });
  renderSteps();
  renderNav();
  renderSummary();
}

// The sidebar and the footer are built once and then only updated: a field's
// blur re-renders, and a button replaced between mousedown and mouseup never
// receives the click — "Weiter" would need two clicks after typing.
let stepButtons = null;
function renderSteps() {
  if (!stepButtons) {
    stepButtons = STEPS.map((s) => {
      const num = h('span', { class: 'num' });
      const label = h('span', { class: 'step-label' });
      const button = h('button', { type: 'button', onclick: () => go(s.id) }, num, label);
      const li = h('li', {}, button);
      return { li, button, num, label };
    });
    $('#steps').replaceChildren(...stepButtons.map((b) => b.li));
  }
  STEPS.forEach((s, i) => {
    const b = stepButtons[i];
    const current = s.id === S.step;
    const done = !current && i < stepIndex(S.step) && !s.ready();
    b.li.className = `${current ? 'current' : ''} ${done ? 'done' : ''}`;
    b.button.disabled = !reachable(i) && !current;
    if (current) b.button.setAttribute('aria-current', 'step');
    else b.button.removeAttribute('aria-current');
    b.num.textContent = done ? '✓' : String(i + 1);
    b.label.textContent = t(`step.${s.id}`);
  });
}

let navParts = null;
function renderNav() {
  if (!navParts) {
    navParts = {
      back: h('button', { class: 'btn', type: 'button', onclick: () => go(STEPS[stepIndex(S.step) - 1].id) }),
      hint: h('span', { class: 'hint' }),
      next: h('button', { class: 'btn primary', type: 'button', onclick: () => go(STEPS[stepIndex(S.step) + 1].id) }),
    };
    $('#nav').replaceChildren(navParts.back, navParts.hint, navParts.next);
  }
  const i = stepIndex(S.step);
  const step = STEPS[i];
  const blocker = step.ready();
  const hasNext = i + 1 < STEPS.length && step.id !== 'welcome';
  navParts.back.textContent = `← ${t('back')}`;
  navParts.back.style.visibility = i > 0 ? 'visible' : 'hidden';
  navParts.hint.textContent = blocker && step.id !== 'welcome' ? blocker : '';
  navParts.next.textContent = `${t('next')} →`;
  navParts.next.style.visibility = hasNext ? 'visible' : 'hidden';
  navParts.next.disabled = !hasNext || !!blocker;
}

function renderSummary() {
  const box = $('#summary');
  const p = PREVIEW?.ok ? PREVIEW.plan : null;
  const block = (k, ...v) => h('div', { class: 'sum-block' }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, ...v));
  if (!p && S.form.modules.length === 0) {
    box.replaceChildren(h('h2', {}, t('sum.title')), h('p', { class: 'muted small' }, t('sum.empty')));
    return;
  }
  const modules = S.form.modules.map((id) => CAT.modules.find((m) => m.id === id)).filter(Boolean);
  const kids = [h('h2', {}, t('sum.title'))];
  if (S.form.customer) kids.push(block(t('generate.customer'), S.form.company || S.form.customer));
  if (S.form.domain) kids.push(block(t('sum.domain'), S.form.domain));
  kids.push(block(`${t('sum.modules')} (${modules.length})`, h('div', { class: 'chips' }, modules.map((m) => h('span', { class: 'badge accent', title: tl(m.title) }, m.n)))));
  if (p) {
    kids.push(block(`${t('sum.services')} (${p.services.length})`, h('div', { class: 'chips' }, p.services.map((s) => h('span', { class: 'badge', title: s.label }, s.n)))));
    const pct = Math.min(100, Math.round((p.memory.mb / (p.memory.recommendGb * 1024)) * 100));
    kids.push(block(t('sum.memory'), `${p.memory.recommendGb} GB`, h('div', { class: 'meter' }, h('span', { style: `width:${pct}%` }))));
    const open = missingSettings();
    if (open.length > 0) kids.push(block(t('sum.open'), h('span', { class: 'badge warn' }, String(open.length))));
  }
  box.replaceChildren(...kids);
}

// ── Field builders ───────────────────────────────────────────────────────────

function field({ id, label, help, optional, input, errorField }) {
  const wrap = h('div', { class: 'field', 'data-field': errorField || null },
    h('label', { for: id }, label, optional ? h('span', { class: 'optional' }, ' ', t('optional')) : null),
    input,
    help ? h('div', { class: 'help' }, help) : null,
    errorField ? h('div', { class: 'error', role: 'alert' }) : null);
  if (errorField) {
    input.addEventListener('blur', () => { wrap.dataset.touched = '1'; refresh(); });
    if (input.value) wrap.dataset.touched = '1';
  }
  return wrap;
}

function textInput(id, value, oninput, attrs = {}) {
  return h('input', { id, type: 'text', value: value ?? '', autocomplete: 'off', spellcheck: 'false', oninput: (e) => oninput(e.target.value), ...attrs });
}

function slugify(text) {
  return text.toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/\b(gmbh|gesmbh|ag|kg|og|e\.?u\.?|ug|ltd|inc|co)\b\.?/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

// ── 0 Welcome ────────────────────────────────────────────────────────────────

function renderWelcome(root) {
  const env = CAT.environment;
  const row = (cls, text) => h('div', { class: `checkrow ${cls}` }, h('span', { class: 'dot' }), h('span', { class: 'what' }, text));
  const osName = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[env.platform] ?? env.platform;
  root.append(
    h('h1', {}, t('welcome.title')),
    h('p', { class: 'lead' }, t('welcome.lead')),
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn primary', type: 'button', onclick: () => {
        Object.assign(S, { form: { ...blankForm(), imageVersion: env.container ? env.imageVersion : '' }, settings: {}, customerTouched: false, overwrite: false, keepSecrets: true, result: null, stackDir: null, passSaved: false });
        PREVIEW = null;
        go('customer');
      } }, t('welcome.start'), ' →')),
    h('h2', {}, t('welcome.how')),
    h('div', { class: 'cards' },
      ['how1', 'how2', 'how3', 'how4'].map((k, i) => h('div', { class: 'card' }, h('h3', {}, h('span', { class: 'badge accent' }, String(i + 1))), h('p', { class: 'small' }, t(`welcome.${k === 'how4' && env.container ? 'how4c' : k}`))))),
    h('h2', {}, t('welcome.system')),
    env.container
      ? h('div', { class: 'checks' },
        row('ok', t('welcome.container', { v: env.imageVersion || '—' })),
        row('ok', t('welcome.mounted', { v: env.hostDir || env.defaultsDir })))
      : h('div', { class: 'checks' },
        row(env.node.ok ? 'ok' : 'bad', t(env.node.ok ? 'welcome.node' : 'welcome.nodeOld', { v: env.node.version })),
        row(env.docker ? 'ok' : 'warn', env.docker ? t('welcome.docker', { v: env.docker.replace(/^Docker Compose version\s*/i, '') }) : t('welcome.noDocker')),
        row('ok', t('welcome.os', { v: osName }))),
  );
  if (CAT.stacks.length > 0) {
    root.append(
      h('h2', {}, t('welcome.existing')),
      h('p', { class: 'muted small' }, t('welcome.existingHelp')),
      h('div', { class: 'table-wrap' }, h('table', {},
        h('tbody', {}, CAT.stacks.map((s) => h('tr', {},
          h('td', {}, h('strong', {}, s.customer), h('div', { class: 'muted small' }, s.domain)),
          h('td', {}, h('div', { class: 'chips' }, s.modules.map((n) => h('span', { class: 'badge' }, n)))),
          h('td', { class: 'muted small' }, t('welcome.generated', { v: new Date(s.generatedAt).toLocaleDateString(S.lang) })),
          h('td', {}, h('button', { class: 'btn small', type: 'button', onclick: () => editStack(s.dir) }, t('welcome.edit')))))))),
    );
  }
}

async function editStack(dir) {
  try {
    const loaded = await api('/api/load', { dir });
    Object.assign(S, {
      form: { ...blankForm(), ...loaded.form, browsers: loaded.form.browsers ?? 2 },
      settings: loaded.settings,
      customerTouched: true,
      overwrite: true,
      keepSecrets: true,
      result: null,
      stackDir: dir,
      passSaved: true,
    });
    await runPreview();
    go('modules');
  } catch (err) {
    toast(err.message);
  }
}

// ── 1 Customer ───────────────────────────────────────────────────────────────

function renderCustomer(root) {
  const slug = textInput('customer', S.form.customer, (v) => { S.customerTouched = true; S.form.customer = v.trim(); changed(); });
  const company = textInput('company', S.form.company, (v) => {
    S.form.company = v;
    if (!S.customerTouched) { S.form.customer = slugify(v); slug.value = S.form.customer; slug.closest('.field').dataset.touched = '1'; }
    if (!S.settings.SELLER_NAME || S.settings.SELLER_NAME === S.lastCompany) S.settings.SELLER_NAME = v;
    S.lastCompany = v;
    changed();
  }, { autocomplete: 'organization', spellcheck: 'true' });
  const domainHelp = h('div', { class: 'help' });
  dynamic.push(() => { domainHelp.textContent = t('customer.domainHelp', { d: S.form.domain || 'erp.beispiel.at' }); });
  const ownerInput = h('input', { id: 'owner', type: 'email', value: S.form.ownerEmail, placeholder: `admin@${S.form.domain || 'erp.beispiel.at'}`, oninput: (e) => { S.form.ownerEmail = e.target.value.trim(); changed(); } });
  const ownerField = field({ id: 'owner', label: t('customer.owner'), help: t('customer.ownerHelp', { d: S.form.domain || 'erp.beispiel.at' }), optional: true, errorField: 'ownerEmail', input: ownerInput });
  dynamic.push(() => {
    ownerInput.placeholder = `admin@${S.form.domain || 'erp.beispiel.at'}`;
    const help = ownerField.querySelector('.help');
    if (help) help.textContent = t('customer.ownerHelp', { d: S.form.domain || 'erp.beispiel.at' });
  });
  const domain = field({ id: 'domain', label: t('customer.domain'), errorField: 'domain', input: textInput('domain', S.form.domain, (v) => { S.form.domain = v.trim().toLowerCase(); changed(); }, { placeholder: 'erp.beispiel.at', inputmode: 'url' }) });
  domain.insertBefore(domainHelp, domain.querySelector('.error'));
  const language = h('select', { id: 'language', onchange: (e) => { S.form.language = e.target.value; changed(); } },
    CAT.languages.map((l) => h('option', { value: l.code }, l.name)));
  language.value = S.form.language || 'en';
  root.append(
    h('h1', {}, t('customer.title')),
    h('p', { class: 'lead' }, t('customer.lead')),
    field({ id: 'company', label: t('customer.company'), help: t('customer.companyHelp'), input: company, optional: true }),
    field({ id: 'customer', label: t('customer.slug'), help: t('customer.slugHelp'), errorField: 'customer', input: slug }),
    domain,
    field({ id: 'language', label: t('customer.language'), help: t('customer.languageHelp'), errorField: 'language', input: language }),
    field({ id: 'acme', label: t('customer.acme'), help: t('customer.acmeHelp'), errorField: 'acmeEmail', input: h('input', { id: 'acme', type: 'email', value: S.form.acmeEmail, placeholder: 'it@ihre-firma.at', oninput: (e) => { S.form.acmeEmail = e.target.value.trim(); changed(); } }) }),
    ownerField,
    h('details', {}, h('summary', { class: 'muted' }, t('customer.advanced')),
      h('div', { style: 'margin-top:14px' }, field({ id: 'org', label: t('customer.org'), help: t('customer.orgHelp'), optional: true, errorField: 'org', input: textInput('org', S.form.org, (v) => { S.form.org = v.trim(); changed(); }, { placeholder: S.form.customer || '' }) }))),
  );
}

function changed() {
  // A local model needs PS-04 as its caller; when the module that brought
  // PS-04 is deselected the choice goes with it, rather than blocking every
  // later step on an error about a field that is no longer shown.
  const ai = S.form.allServices || S.form.modules.some((id) => CAT?.modules.find((m) => m.id === id)?.services.includes('ps-04-ai-platform'));
  if (!ai && S.form.localModel) { S.form.localModel = ''; S.form.localModelGpu = false; }
  save();
  schedulePreview();
  renderNav();
}

// ── 2 Modules ────────────────────────────────────────────────────────────────

function renderModules(root) {
  let query = '';
  const grid = h('div', { class: 'cards' });
  const count = h('span', { class: 'muted' });
  const draw = () => {
    const q = query.toLowerCase();
    grid.replaceChildren(...CAT.modules
      .filter((m) => !q || [m.n, tl(m.title), tl(m.body), tl(m.task), m.label].join(' ').toLowerCase().includes(q))
      .map((m) => {
        const on = S.form.modules.includes(m.id);
        const c = m.constraints;
        const tags = [
          h('span', { class: 'badge accent' }, m.n),
          c.supportsSso ? h('span', { class: 'badge' }, t('tag.sso')) : h('span', { class: 'badge warn' }, t('tag.ownLogin')),
          c.installable ? h('span', { class: 'badge' }, t('tag.app')) : null,
          c.acceptsSourceDb ? h('span', { class: 'badge' }, t('tag.source')) : null,
        ];
        return h('label', { class: `choice ${on ? 'on' : ''}` },
          h('input', { type: 'checkbox', checked: on, onchange: (e) => toggleModule(m.id, e.target.checked) }),
          h('span', { class: 'title' }, tl(m.title)),
          h('span', { class: 'desc' }, tl(m.body) || tl(m.task)),
          h('span', { class: 'tags' }, tags));
      }));
    count.textContent = t('modules.count', { n: S.form.modules.length });
  };
  const toggleModule = (id, on) => {
    S.form.modules = on ? [...new Set([...S.form.modules, id])] : S.form.modules.filter((x) => x !== id);
    // Keep the catalogue order: the manifest and the subdomains read better that way.
    S.form.modules = CAT.modules.map((m) => m.id).filter((x) => S.form.modules.includes(x));
    if (S.form.sourceDb && !S.form.modules.includes(S.form.sourceDb)) S.form.sourceDb = '';
    draw();
    changed();
  };
  root.append(
    h('h1', {}, t('modules.title')),
    h('p', { class: 'lead' }, t('modules.lead')),
    h('div', { class: 'section-head' },
      h('input', { class: 'search', type: 'search', placeholder: t('modules.search'), oninput: (e) => { query = e.target.value; draw(); } }),
      h('div', { class: 'inline' }, count,
        h('button', { class: 'btn small', type: 'button', onclick: () => { S.form.modules = CAT.modules.map((m) => m.id); draw(); changed(); } }, t('modules.all')),
        h('button', { class: 'btn small', type: 'button', onclick: () => { S.form.modules = []; S.form.sourceDb = ''; draw(); changed(); } }, t('modules.none')))),
    grid,
  );
  draw();
}

// ── 3 Platform ───────────────────────────────────────────────────────────────

function renderPlatform(root) {
  root.append(h('h1', {}, t('platform.title')), h('p', { class: 'lead' }, t('platform.lead')));
  const services = h('div');
  const options = h('div');
  root.append(services, options);
  dynamic.push(() => {
    if (!PREVIEW?.ok) { services.replaceChildren(); options.replaceChildren(); return; }
    const p = PREVIEW.plan;
    const svcCards = p.services.map((s) => {
      const info = CAT.services.find((x) => x.id === s.id);
      return h('div', { class: 'card' },
        h('h3', {}, h('span', { class: 'badge' }, s.n), tl(info?.title) || s.label),
        h('p', { class: 'small muted' }, tl(info?.purpose)),
        h('div', { class: 'chips' }, s.neededBy.length > 0
          ? [h('span', { class: 'small muted' }, `${t('platform.neededBy')}:`), ...s.neededBy.map((n) => h('span', { class: 'badge accent' }, n))]
          : h('span', { class: 'badge' }, t('platform.allExtra'))));
    });
    const kids = [h('h2', {}, t('platform.services', { n: p.services.length })), h('div', { class: 'cards' }, svcCards)];
    if (p.services.some((s) => s.id === 'ps-12-banking')) kids.push(h('div', { class: 'callout warn' }, h('strong', {}, t('platform.ebics')), t('platform.ebicsText')));
    if (p.ticker.length > 0) kids.push(h('div', { class: 'callout info' }, h('strong', {}, t('platform.ticker')), t('platform.tickerText', { v: p.ticker.join(', ') })));
    if (p.bridges.length > 0) kids.push(h('div', { class: 'callout info' }, h('strong', {}, t('platform.bridges')), t('platform.bridgesText'), ' ', p.bridges.map((b) => `${b.from} → ${b.to}`).join(', ')));
    services.replaceChildren(...kids);

    // Options are rebuilt only when what they offer changes, so a slider being dragged keeps its focus.
    const key = JSON.stringify([p.acceptsSource, p.sourceCandidates.map((c) => c.id), p.hasBrowser, p.hasAi, p.hasMail, S.lang]);
    if (options.dataset.key === key) return;
    options.dataset.key = key;
    const opt = [h('h2', {}, t('platform.options')),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: S.form.allServices, onchange: (e) => { S.form.allServices = e.target.checked; changed(); } }),
        h('span', {}, h('strong', {}, t('platform.allServices')), h('div', { class: 'muted small' }, t('platform.allServicesHelp'))))];
    if (p.acceptsSource.length > 0) {
      const note = h('div', { class: 'help' });
      const showNote = () => {
        const c = p.sourceCandidates.find((x) => x.id === S.form.sourceDb);
        note.textContent = c?.views ? t('platform.sourceViews', { n: c.n }) : t('platform.sourceHelp');
      };
      const select = h('select', { id: 'sourceDb', onchange: (e) => { S.form.sourceDb = e.target.value; showNote(); changed(); } },
        h('option', { value: '' }, t('platform.sourceNone')),
        p.sourceCandidates.map((c) => h('option', { value: c.id }, `${c.n} — ${tl(CAT.modules.find((m) => m.id === c.id)?.title)}`)));
      select.value = S.form.sourceDb || '';
      showNote();
      opt.push(h('div', { class: 'field', 'data-field': 'sourceDb' }, h('label', { for: 'sourceDb' }, t('platform.source')), select, note, h('div', { class: 'error' })));
    }
    if (p.hasBrowser) {
      const label = h('label', { for: 'browsers' });
      const show = () => (label.textContent = t('platform.browsers', { n: S.form.browsers }));
      show();
      opt.push(h('div', { class: 'field' }, label,
        h('input', { id: 'browsers', type: 'range', min: 1, max: 20, step: 1, value: S.form.browsers, oninput: (e) => { S.form.browsers = Number(e.target.value); show(); changed(); } }),
        h('div', { class: 'help' }, t('platform.browsersHelp'))));
    }
    if (p.hasAi) {
      const gb = (mb) => (mb / 1024).toFixed(1);
      // The engine's ceiling is the model's measured need plus 1 GB (deploy/local-models.mjs).
      const select = h('select', { id: 'localModel', onchange: (e) => { S.form.localModel = e.target.value; gpu.hidden = !S.form.localModel; changed(); } },
        h('option', { value: '' }, t('platform.aiNone')),
        p.localModels.map((m) => h('option', { value: m.id }, t('platform.aiModel', { id: m.id, tier: m.tier, gb: gb(m.ramMb + 1024), dl: gb(m.sizeMb) }))));
      select.value = S.form.localModel || '';
      const gpu = h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: S.form.localModelGpu, onchange: (e) => { S.form.localModelGpu = e.target.checked; changed(); } }),
        h('span', {}, h('strong', {}, t('platform.aiGpu')), h('div', { class: 'muted small' }, t('platform.aiGpuHelp'))));
      gpu.hidden = !S.form.localModel;
      opt.push(h('div', { class: 'field', 'data-field': 'localModel' }, h('label', { for: 'localModel' }, t('platform.ai')), select, h('div', { class: 'help' }, t('platform.aiHelp')), gpu, h('div', { class: 'error' })));
    }
    if (p.hasMail) {
      const select = h('select', { id: 'mail', onchange: (e) => { S.form.mail = e.target.value; changed(); } },
        ['none', 'smtp', 'resend'].map((m) => h('option', { value: m }, t(`platform.mail.${m}`))));
      select.value = S.form.mail || 'none';
      opt.push(h('div', { class: 'field', 'data-field': 'mail' }, h('label', { for: 'mail' }, t('platform.mail')), select, h('div', { class: 'help' }, t('platform.mailHelp')), h('div', { class: 'error' })));
    }
    options.replaceChildren(...opt);
  });
}

// ── 4 Company ────────────────────────────────────────────────────────────────

function renderCompany(root) {
  root.append(h('h1', {}, t('company.title')), h('p', { class: 'lead' }, t('company.lead')));
  const form = h('div', { class: 'grid2' });
  const note = h('div');
  root.append(note, form);
  let built = '';
  dynamic.push(() => {
    const settings = PREVIEW?.ok ? PREVIEW.plan.settings.filter((s) => s.name !== 'ACME_EMAIL') : [];
    const missing = missingSettings();
    note.replaceChildren(settings.length === 0
      ? h('div', { class: 'callout ok' }, t('company.none'))
      : missing.length > 0 ? h('div', { class: 'callout warn' }, t('company.missing', { n: missing.length })) : '');
    const key = settings.map((s) => s.name).join(',') + S.lang;
    if (key === built) return;
    built = key;
    form.replaceChildren(...settings.map((s) => {
      const id = `set-${s.name}`;
      const label = T[S.lang][`set.${s.name}`] ?? s.name;
      const help = T[S.lang][`set.${s.name}Help`] ?? s.hint;
      const set = (v) => { S.settings[s.name] = v; save(); renderSummary(); renderNav(); refreshNoteOnly(); };
      if (s.name === 'SELLER_ADDRESS') {
        const ta = h('textarea', { id, rows: 3, placeholder: 'Beispielgasse 8/15\n1010 Wien\nÖsterreich', oninput: (e) => set(e.target.value.split('\n').map((l) => l.trim()).filter(Boolean).join('|')) });
        ta.value = (S.settings[s.name] || '').split('|').join('\n');
        return h('div', { style: 'grid-column:1/-1' }, field({ id, label, help, input: ta }));
      }
      return field({ id, label, help, input: textInput(id, S.settings[s.name], set, { spellcheck: 'true' }) });
    }));
  });
  const refreshNoteOnly = () => dynamic[0]();
}

// ── 5 Server ─────────────────────────────────────────────────────────────────

function renderServer(root) {
  const lead = h('p', { class: 'lead' }, t('server.lead'));
  root.append(h('h1', {}, t('server.title')), lead);
  const dnsTitle = h('h2', {}, t('server.dns'));
  const dnsHelp = h('p', { class: 'muted small' }, t('server.dnsHelp'));
  const reach = h('div');
  const cert = h('div');
  const dns = h('div');
  const size = h('div');
  const folderState = h('div');
  const outInput = textInput('out', S.form.out, (v) => { S.form.out = v.trim(); changed(); }, { placeholder: PREVIEW?.ok ? PREVIEW.plan.out : '' });
  const folderHelp = h('div', { class: 'help' });
  const imageNote = h('div');
  dynamic.push(() => imageNote.replaceChildren(
    CAT.environment.container ? h('div', { class: 'callout info' }, t('server.imageFixed', { v: CAT.environment.imageVersion })) : '',
    PREVIEW?.ok && PREVIEW.plan.images ? h('div', { class: 'callout info' }, t('server.imagePrivate')) : ''));
  // Where the stack is reached from, and where its certificate comes from.
  // Rebuilt when the choice changes, so only what applies is shown.
  const renderReach = () => {
    const internal = S.form.network === 'internal';
    const radio = (name, value, current, label, help, onpick) => h('label', { class: 'check' },
      h('input', { type: 'radio', name, value, checked: current === value, onchange: () => onpick(value) }),
      h('span', {}, h('strong', {}, label), h('div', { class: 'muted small' }, help)));
    const pickNetwork = (value) => {
      S.form.network = value;
      // The internet's default needs no choice; the company network needs one.
      if (value === 'public') { S.form.tls = ''; S.form.bind = ''; }
      changed(); renderReach();
    };
    const pickTls = (value) => { S.form.tls = value; changed(); renderReach(); };
    reach.replaceChildren(
      h('div', { class: 'field', 'data-field': 'network', 'data-touched': '1' },
        radio('network', 'public', S.form.network || 'public', t('net.public'), t('net.publicHelp'), pickNetwork),
        radio('network', 'internal', S.form.network, t('net.internal'), t('net.internalHelp'), pickNetwork),
        h('div', { class: 'error', role: 'alert' })),
      internal ? h('div', { class: 'field', 'data-field': 'tls', 'data-touched': '1' },
        h('label', {}, t('net.tls')),
        radio('tls', 'internal', S.form.tls, t('net.tls.internal'), t('net.tls.internalHelp'), pickTls),
        radio('tls', 'files', S.form.tls, t('net.tls.files'), t('net.tls.filesHelp'), pickTls),
        h('div', { class: 'error', role: 'alert' })) : '',
      internal ? field({ id: 'bind', label: t('net.bind'), help: t('net.bindHelp'), optional: true, errorField: 'bind',
        input: textInput('bind', S.form.bind, (v) => { S.form.bind = v.trim(); changed(); }, { placeholder: '10.0.0.5' }) }) : '',
      internal ? h('div', { class: 'callout info' }, t('net.noHttp')) : '');
  };
  renderReach();
  // In the company network the address is the one the ports are bound to.
  const ipField = h('div', { class: 'field' }, h('label', { for: 'ip' }, t('server.ip'), h('span', { class: 'optional' }, ' ', t('optional'))),
    textInput('ip', S.ip, (v) => { S.ip = v.trim(); save(); dynamic.forEach((f) => f()); }, { placeholder: '203.0.113.10' }));
  root.append(
    h('h2', {}, t('net.title')), reach,
    dnsTitle, dnsHelp,
    ipField,
    dns,
    cert,
    h('h2', {}, t('server.size')), size,
    h('h2', {}, t('server.images')),
    field({ id: 'imageVersion', label: t('server.imageVersion'), help: t('server.imageVersionHelp'), optional: true, errorField: 'imageVersion',
      input: textInput('imageVersion', S.form.imageVersion, (v) => { S.form.imageVersion = v.trim(); changed(); }, { placeholder: '1.0.0' }) }),
    imageNote,
    h('div', { class: 'field', 'data-field': 'offline', 'data-touched': '1' },
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: S.form.offline === true, onchange: (e) => { S.form.offline = e.target.checked; changed(); } }),
        h('span', {}, h('strong', {}, t('server.offline')), h('div', { class: 'muted small' }, t('server.offlineHelp')))),
      h('div', { class: 'error' })),
    h('details', {}, h('summary', { class: 'muted' }, t('customer.advanced')),
      h('div', { style: 'margin-top:14px' }, field({ id: 'imageRegistry', label: t('server.imageRegistry'), help: t('server.imageRegistryHelp', { d: CAT.environment.imageRegistry }), optional: true, errorField: 'imageRegistry',
        input: textInput('imageRegistry', S.form.imageRegistry, (v) => { S.form.imageRegistry = v.trim(); changed(); }, { placeholder: CAT.environment.imageRegistry }) }),
      field({ id: 'imageDigests', label: t('server.imageDigests'), help: t('server.imageDigestsHelp'), optional: true, errorField: 'imageDigests',
        input: textInput('imageDigests', S.form.imageDigests, (v) => { S.form.imageDigests = v.trim(); changed(); }, { placeholder: `${CAT.environment.defaultsDir || ''}/images-${S.form.imageVersion || '1.0.0'}.json` }) }))),
    h('h2', {}, t('server.folder')),
    h('div', { class: 'field' }, h('label', { for: 'out' }, t('server.folderLabel')), outInput, folderHelp),
    folderState,
  );
  let folderKey = '';
  dynamic.push(() => {
    // What the choice on this page says applies at once, also while the
    // preview is invalid — stale hints from the other network would mislead.
    const chosenInternal = S.form.network === 'internal';
    lead.textContent = t(chosenInternal ? 'server.leadInternal' : 'server.lead');
    ipField.hidden = chosenInternal;
    dnsTitle.textContent = t(chosenInternal ? 'server.dnsInternal' : 'server.dns');
    dnsHelp.textContent = chosenInternal ? t('server.dnsInternalHelp', { d: S.form.domain }) : t('server.dnsHelp');
    if (!PREVIEW?.ok) {
      cert.replaceChildren();
      dns.replaceChildren();
      return;
    }
    const p = PREVIEW.plan;
    const internal = p.network === 'internal';
    const target = (internal && p.bind) || S.ip || '<IP>';
    const c = p.certificate ?? { state: 'not-needed', problems: [] };
    cert.replaceChildren(
      p.domain.endsWith('.local') ? h('div', { class: 'callout warn' }, t('cert.local')) : '',
      p.tls === 'files' ? h('div', {},
        h('h2', {}, t('cert.title')),
        c.state === 'ok' ? h('div', { class: 'callout ok' }, t('cert.ok'))
          : c.state === 'invalid' ? h('div', { class: 'callout bad' }, t('cert.invalid'), h('ul', {}, c.problems.map((x) => h('li', {}, x))))
            : h('div', { class: 'callout warn' }, t('cert.missing'), h('ul', {},
              h('li', {}, h('span', { class: 'mono small' }, hostPath(c.cert)), ' — ', t('cert.missingCert')),
              h('li', {}, h('span', { class: 'mono small' }, hostPath(c.key)), ' — ', t('cert.missingKey')),
              h('li', {}, h('span', { class: 'mono small' }, hostPath(`${c.dir}/ca.crt`)), ' — ', t('cert.missingCa'))))) : '',
      p.tls === 'internal' ? h('div', {}, h('h2', {}, t('cert.title')), h('div', { class: 'callout info' }, t('cert.internal', { p: hostPath(c.root) }))) : '');
    dns.replaceChildren(
      h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, t('server.name')), h('th', {}, t('server.type')), h('th', {}, t('server.target')), h('th', {}, ''))),
        h('tbody', {}, p.dns.map((name) => h('tr', {}, h('td', { class: 'mono' }, name), h('td', {}, 'A'), h('td', { class: 'mono' }, target), h('td', {}, copyBtn(name))))))),
      h('div', { class: 'btn-row' }, copyBtn(() => p.dns.map((n) => `${n}.  A  ${target}`).join('\n'), t('server.copyAll'))));
    size.replaceChildren(h('div', { class: 'card' },
      h('h3', {}, t('server.sizeText', { gb: p.memory.recommendGb })),
      h('p', { class: 'small muted' }, t('server.sizeDetail', { p: p.memory.processes, mb: p.memory.mb }))));
    folderHelp.textContent = t('server.folderHelp', { d: hostPath(p.out) });
    outInput.placeholder = p.out;
    const key = `${p.folder}|${p.hasEnv}|${S.overwrite}|${S.keepSecrets}|${S.lang}`;
    if (key === folderKey) return;
    folderKey = key;
    const kids = [];
    const cls = { missing: 'ok', empty: 'ok', stack: 'warn', other: 'warn', file: 'bad' }[p.folder];
    kids.push(h('div', { class: `callout ${cls}` }, t(`server.folder.${p.folder}`), ' ', h('span', { class: 'mono small' }, p.out)));
    if (p.folder === 'stack' || p.folder === 'other') {
      kids.push(h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: S.overwrite, onchange: (e) => { S.overwrite = e.target.checked; changed(); refresh(); } }),
        h('span', {}, h('strong', {}, t('server.overwrite')), h('div', { class: 'muted small' }, t('server.overwriteHelp')))));
      if (p.hasEnv && S.overwrite) {
        kids.push(h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: S.keepSecrets, onchange: (e) => { S.keepSecrets = e.target.checked; save(); refresh(); } }),
          h('span', {}, h('strong', {}, t('server.keep')), h('div', { class: 'muted small' }, t('server.keepHelp')))));
        if (!S.keepSecrets) kids.push(h('div', { class: 'callout bad' }, t('server.keepOff')));
      }
    }
    folderState.replaceChildren(...kids);
  });
}

// ── 6 Generate ───────────────────────────────────────────────────────────────

function renderGenerate(root) {
  root.append(h('h1', {}, t('generate.title')), h('p', { class: 'lead' }, t('generate.lead')));
  const review = h('div');
  const action = h('div');
  const result = h('div');
  root.append(review, action, result);
  dynamic.push(() => {
    if (!PREVIEW?.ok) return;
    const p = PREVIEW.plan;
    const open = missingSettings();
    const row = (k, v) => h('tr', {}, h('th', { style: 'width:30%' }, k), h('td', { style: 'text-align:left' }, v));
    review.replaceChildren(h('div', { class: 'table-wrap' }, h('table', {}, h('tbody', {},
      row(t('generate.customer'), `${S.form.company ? `${S.form.company} · ` : ''}${p.customer}`),
      row(t('generate.domain'), p.domain),
      row(t('generate.language'), CAT.languages.find((l) => l.code === S.form.language)?.name ?? CAT.languages[0].name),
      row(t('generate.modules'), h('div', { class: 'chips' }, p.modules.map((m) => h('span', { class: 'badge accent', title: m.url }, m.n)))),
      row(t('generate.services'), h('div', { class: 'chips' }, p.services.map((s) => h('span', { class: 'badge', title: s.label }, s.n)))),
      row(t('generate.folder'), h('span', { class: 'mono small' }, hostPath(p.out))),
      row(t('generate.open'), open.length > 0 ? h('span', { class: 'badge warn' }, open.map((s) => T[S.lang][`set.${s.name}`] ?? s.name).join(', ')) : t('generate.none'))))));
  });
  const button = h('button', { class: 'btn primary', type: 'button', onclick: doGenerate }, S.result ? t('generate.regen') : t('generate.go'));
  action.append(h('div', { class: 'btn-row' }, button));
  const showResult = () => {
    const r = S.result;
    if (!r) { result.replaceChildren(); return; }
    const pwCell = (pw) => {
      const span = h('span', { class: 'secret' }, '••••••••••••');
      let shown = false;
      const toggle = h('button', { class: 'btn small', type: 'button', onclick: () => { shown = !shown; span.textContent = shown ? pw : '••••••••••••'; toggle.textContent = shown ? t('hide') : t('show'); } }, t('show'));
      return h('div', { class: 'inline', style: 'justify-content:flex-end' }, span, toggle, copyBtn(pw));
    };
    result.replaceChildren(
      h('div', { class: 'callout ok' }, h('strong', {}, t('generate.done')), t('generate.doneText', { n: r.files.length, d: hostPath(r.dir) }), r.kept > 0 ? ` ${t('generate.kept', { k: r.kept, f: r.fresh })}` : ''),
      h('div', { class: 'callout warn' }, t('generate.secretFile')),
      r.pinned ? h('div', { class: 'callout info' }, t('generate.pinned', { v: r.pinned })) : '',
      r.owner ? h('h2', {}, t('generate.owner')) : '',
      r.owner ? h('p', { class: 'muted small' }, t('generate.ownerHelp')) : '',
      r.owner ? h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, t('generate.user')), h('th', {}, t('generate.password')))),
        h('tbody', {}, h('tr', {}, h('td', { class: 'mono' }, r.owner.email, ' ', copyBtn(r.owner.email)), h('td', {}, pwCell(r.owner.password)))))) : '',
      r.credentials.length > 0 ? h('h2', {}, t('generate.creds')) : '',
      r.credentials.length > 0 ? h('p', { class: 'muted small' }, t('generate.credsHelp')) : '',
      r.credentials.length > 0 ? h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, t('generate.module')), h('th', {}, 'URL'), h('th', {}, t('generate.user')), h('th', {}, t('generate.password')))),
        h('tbody', {}, r.credentials.map((c) => h('tr', {}, h('td', {}, h('span', { class: 'badge accent' }, c.n), ' ', tl(CAT.modules.find((m) => m.id === c.id)?.title) || c.title), h('td', { class: 'mono small' }, c.url), h('td', { class: 'mono' }, c.user), h('td', {}, pwCell(c.password))))))) : '',
      r.sso.length > 0 ? h('p', { class: 'muted small' }, t('generate.sso', { v: r.sso.join(', '), o: r.org })) : '',
    );
  };
  showResult();
  async function doGenerate() {
    button.disabled = true;
    try {
      const r = await api('/api/generate', { form: formForServer(), settings: S.settings, overwrite: S.overwrite, keepSecrets: S.keepSecrets });
      S.result = r;
      S.stackDir = r.dir;
      // A second click must not refuse its own output: from here on the folder is ours to overwrite, secrets kept.
      S.overwrite = true;
      S.keepSecrets = true;
      save();
      button.textContent = t('generate.regen');
      showResult();
      await runPreview();
      result.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      result.replaceChildren(h('div', { class: 'callout bad' }, err.message));
    } finally {
      button.disabled = false;
    }
  }
}

// ── 7 Backup ─────────────────────────────────────────────────────────────────

function renderBackup(root) {
  root.append(h('h1', {}, t('backup.title')), h('p', { class: 'lead' }, t('backup.lead')));
  const body = h('div', {}, h('div', { class: 'status-line' }, h('span', { class: 'spinner' })));
  root.append(body);
  api('/api/backup/read', { dir: S.stackDir }).then((b) => { BACKUP = b; drawBackup(body); }).catch((err) => body.replaceChildren(h('div', { class: 'callout bad' }, err.message)));
}

function drawBackup(body) {
  const b = BACKUP;
  const list = h('div');
  const adder = h('div');
  const status = h('div');
  const drawList = () => {
    list.replaceChildren(b.targets.length === 0
      ? h('div', { class: 'callout warn' }, t('backup.noTargets'))
      : h('div', { class: 'checks' }, b.targets.map((target, i) => h('div', { class: 'checkrow ok' }, h('span', { class: 'dot' }), h('span', { class: 'what mono' }, target),
        h('button', { class: 'btn small danger', type: 'button', onclick: () => { b.targets.splice(i, 1); drawList(); } }, t('remove'))))));
  };
  const kinds = [
    { id: 'dir', icon: '🗄️' },
    { id: 'sftp', icon: '🔐' },
    { id: 's3', icon: '☁️' },
  ];
  const drawAdder = (kind) => {
    const picker = h('div', { class: 'big-choices' }, kinds.map((k) => h('button', { type: 'button', class: `big-choice ${kind === k.id ? 'on' : ''}`, onclick: () => drawAdder(k.id) },
      h('span', { class: 'icon', 'aria-hidden': 'true' }, k.icon), h('span', { class: 'title' }, t(`backup.kind.${k.id}`)), h('span', { class: 'desc' }, t(`backup.kind.${k.id}Desc`)))));
    if (!kind) { adder.replaceChildren(h('h3', {}, t('backup.add')), picker); return; }
    const v = {};
    const input = (key, label, def = '', attrs = {}, help) => {
      v[key] = def;
      return field({ id: `bk-${key}`, label, help, input: textInput(`bk-${key}`, def, (x) => (v[key] = x.trim()), attrs) });
    };
    let fields;
    let build;
    if (kind === 'dir') {
      fields = [input('path', t('backup.dir.path'), '/mnt/nas/0815-backups', {}, t('backup.dir.help'))];
      build = () => v.path;
    } else if (kind === 'sftp') {
      fields = [h('div', { class: 'grid2' }, input('host', t('backup.sftp.host'), 'nas.local'), input('user', t('backup.sftp.user'), 'backup'), input('port', t('backup.sftp.port'), '22'), input('path', t('backup.sftp.path'), '/backups/0815')),
        field({ id: 'bk-key', label: t('backup.sftp.key'), help: t('backup.sftp.keyHelp'), optional: true, input: textInput('bk-key', b.sftpIdentity, (x) => (b.sftpIdentity = x.trim()), { placeholder: '~/.ssh/id_ed25519' }) })];
      build = () => v.host && `sftp://${encodeURIComponent(v.user || 'backup')}@${v.host}${v.port && v.port !== '22' ? `:${v.port}` : ''}/${(v.path || '').replace(/^\/+/, '')}`;
    } else {
      fields = [h('div', { class: 'grid2' }, input('bucket', t('backup.s3.bucket'), ''), input('prefix', t('backup.s3.prefix'), S.form.customer || '0815')),
        h('p', { class: 'muted small' }, t('backup.s3.shared')),
        h('div', { class: 'grid2' },
          field({ id: 'bk-endpoint', label: t('backup.s3.endpoint'), help: t('backup.s3.endpointHelp'), optional: true, input: textInput('bk-endpoint', b.s3.endpoint, (x) => (b.s3.endpoint = x.trim()), { placeholder: 'https://…' }) }),
          field({ id: 'bk-region', label: t('backup.s3.region'), input: textInput('bk-region', b.s3.region || 'eu-central-1', (x) => (b.s3.region = x.trim())) }),
          field({ id: 'bk-akid', label: t('backup.s3.key'), input: textInput('bk-akid', b.s3.accessKeyId, (x) => (b.s3.accessKeyId = x.trim())) }),
          field({ id: 'bk-secret', label: t('backup.s3.secret'), input: h('input', { id: 'bk-secret', type: 'password', value: b.s3.secretAccessKey, autocomplete: 'off', oninput: (e) => (b.s3.secretAccessKey = e.target.value.trim()) }) }))];
      if (!b.s3.region) b.s3.region = 'eu-central-1';
      build = () => v.bucket && `s3://${v.bucket}/${v.prefix || ''}`.replace(/\/+$/, '');
    }
    adder.replaceChildren(h('h3', {}, t('backup.add')), picker, h('div', { class: 'card' }, fields,
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn primary', type: 'button', onclick: () => { const target = build(); if (!target) return; if (!b.targets.includes(target)) b.targets.push(target); drawList(); drawAdder(null); } }, t('backup.addTarget')),
        h('button', { class: 'btn', type: 'button', onclick: () => drawAdder(null) }, t('backup.cancel')))));
  };
  drawList();
  drawAdder(null);

  const keepField = (k) => field({ id: `keep-${k}`, label: t(`backup.keep.${k}`), input: h('input', { id: `keep-${k}`, type: 'number', min: 0, value: b.keep[k], oninput: (e) => (b.keep[k] = e.target.value) }) });
  const passBox = h('div', { class: 'passphrase' }, b.passphrase || '—');
  const testJob = h('div');
  const saveBtn = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
    saveBtn.disabled = true;
    try {
      BACKUP = { ...(await api('/api/backup/save', { dir: S.stackDir, backup: b })) };
      Object.assign(b, BACKUP);
      passBox.textContent = b.passphrase;
      status.replaceChildren(h('div', { class: 'callout ok' }, t('backup.saved')));
      drawList();
      if (!CAT.environment.container) testJob.replaceChildren(jobPanel('backup-check', t('backup.test')));
    } catch (err) {
      status.replaceChildren(h('div', { class: 'callout bad' }, err.message));
    } finally {
      saveBtn.disabled = false;
    }
  } }, t('backup.save'));

  body.replaceChildren(
    h('h2', {}, t('backup.targets')), list, adder,
    h('h2', {}, t('backup.pass')),
    h('div', { class: 'callout warn' }, t('backup.passText'), passBox, h('div', { class: 'btn-row' }, copyBtn(() => b.passphrase)),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: S.passSaved, onchange: (e) => { S.passSaved = e.target.checked; save(); } }), h('span', {}, t('backup.passSaved')))),
    h('h2', {}, t('backup.alerts')),
    field({ id: 'alert', label: t('backup.alert'), optional: true, input: h('input', { id: 'alert', type: 'url', value: b.alertUrl, placeholder: 'https://…', oninput: (e) => (b.alertUrl = e.target.value.trim()) }) }),
    field({ id: 'hb', label: t('backup.heartbeat'), help: t('backup.heartbeatHelp'), optional: true, input: h('input', { id: 'hb', type: 'url', value: b.heartbeatUrl, placeholder: 'https://hc-ping.com/…', oninput: (e) => (b.heartbeatUrl = e.target.value.trim()) }) }),
    h('details', {}, h('summary', { class: 'muted' }, t('backup.keep')), h('div', { class: 'grid2', style: 'margin-top:14px' }, ['daily', 'weekly', 'monthly', 'local'].map(keepField))),
    h('div', { class: 'btn-row' }, saveBtn), status, testJob,
    ...(CAT.environment.container ? [h('div', { class: 'callout info' }, t('backup.containerNote'))] : []),
    h('h2', {}, t('backup.cron')), h('p', { class: 'muted small' }, t(b.cron.includes('backup.sh run') ? 'backup.cronScript' : 'backup.cronText')),
    h('div', { class: 'inline' }, h('pre', { class: 'secret', style: 'flex:1;margin:0;white-space:pre-wrap' }, b.cron), copyBtn(b.cron)),
  );
  if (b.targets.length > 0 && !CAT.environment.container) testJob.replaceChildren(jobPanel('backup-check', t('backup.test')));
}

// ── 8 Launch ─────────────────────────────────────────────────────────────────

/** The stack's status as the internet sees it: each module's /api/health, fetched by the assistant. */
function statusCard() {
  const result = h('div');
  const button = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
    button.disabled = true;
    result.replaceChildren(h('span', { class: 'inline' }, h('span', { class: 'spinner' }), t('job.running')));
    try {
      const { results } = await api('/api/status', { dir: S.stackDir });
      result.replaceChildren(h('div', { class: 'checks' }, results.map((r) => h('div', { class: `checkrow ${r.ok ? 'ok' : 'bad'}` }, h('span', { class: 'dot' }),
        h('span', { class: 'what' }, h('span', { class: 'badge accent' }, r.n), ' ', h('span', { class: 'mono small' }, r.url)),
        h('span', { class: 'small' }, r.ok ? t('launch.statusOk') : t('launch.statusBad', { v: r.status ?? r.error }))))));
    } catch (err) {
      result.replaceChildren(h('div', { class: 'callout bad' }, err.message));
    } finally {
      button.disabled = false;
    }
  } }, t('launch.statusGo'));
  return h('div', { class: 'card' }, h('h3', {}, t('launch.status')), h('p', { class: 'small muted' }, t('launch.statusText')), h('div', { class: 'btn-row' }, button), result);
}

function renderLaunch(root) {
  if (CAT.environment.container) {
    const dir = hostPath(S.stackDir);
    const cmd = S.form.offline
      ? `cd "${dir}"\n./bundle/load.sh .\ndocker compose up -d\ndocker compose ps`
      : `cd "${dir}"\ndocker login ghcr.io\ndocker compose pull\ndocker compose up -d\ndocker compose ps`;
    root.append(h('h1', {}, t('launch.title')), h('p', { class: 'lead' }, t('launch.containerLead')),
      h('div', { class: 'card' }, h('h3', {}, t('launch.run')), h('p', { class: 'small muted' }, t('launch.runText')), h('pre', { class: 'log' }, cmd), copyBtn(cmd)),
      statusCard());
    return;
  }
  root.append(h('h1', {}, t('launch.title')), h('p', { class: 'lead' }, t('launch.lead')));
  const installInfo = h('p', { class: 'small' });
  dynamic.push(() => {
    if (!PREVIEW?.ok) return;
    const pk = PREVIEW.plan.packages;
    const missing = pk.filter((p) => !p.installed).length;
    installInfo.replaceChildren(h('span', { class: `badge ${missing ? 'warn' : 'ok'}` }, missing ? t('launch.installMissing', { n: missing, t: pk.length }) : t('launch.installOk', { t: pk.length })));
  });
  const dockerCard = h('div', { class: 'card' }, h('h3', {}, t('launch.docker')), h('p', { class: 'small muted' }, t('launch.dockerText')));
  if (S.form.offline) {
    // The bundle is packed here, where Docker reaches the registry, and carried to the offline host.
    const cmd = `cd ${S.stackDir}\n./bundle/load.sh .\ndocker compose up -d\ndocker compose ps`;
    dockerCard.append(h('div', { class: 'callout info' }, t('launch.offline')),
      ...(CAT.environment.docker ? [jobPanel('bundle', t('launch.bundleGo'))] : [h('pre', { class: 'log' }, `node deploy/bundle.mjs create --stack ${S.stackDir}`)]),
      h('p', { class: 'small muted' }, t('launch.offlineThen')), h('pre', { class: 'log' }, cmd), copyBtn(cmd));
  } else if (CAT.environment.docker) {
    dockerCard.append(jobPanel('compose-up', t('launch.dockerGo')), jobPanel('compose-ps', t('launch.dockerPs')));
  } else {
    const cmd = PREVIEW?.ok && PREVIEW.plan.images
      ? `cd ${S.stackDir}\ndocker login ghcr.io\ndocker compose pull\ndocker compose up -d\ndocker compose ps`
      : `cd ${S.stackDir}\ndocker compose up -d --build\ndocker compose ps`;
    dockerCard.append(h('div', { class: 'callout warn' }, t('launch.noDocker')), h('pre', { class: 'log' }, cmd), copyBtn(cmd));
  }
  root.append(
    h('div', { class: 'card' }, h('h3', {}, t('launch.install')), h('p', { class: 'small muted' }, t('launch.installText')), installInfo, jobPanel('install', t('launch.installGo'), () => runPreview())),
    h('div', { class: 'card' }, h('h3', {}, t('launch.smoke')), h('p', { class: 'small muted' }, t('launch.smokeText')), jobPanel('smoke', t('launch.smokeGo'))),
    dockerCard,
    statusCard(),
  );
  const urls = h('div');
  root.append(urls);
  dynamic.push(() => {
    if (!PREVIEW?.ok) return;
    urls.replaceChildren(h('h2', {}, t('launch.urls')), h('p', { class: 'muted small' }, t('launch.urlsText')),
      h('div', { class: 'table-wrap' }, h('table', {}, h('tbody', {}, PREVIEW.plan.modules.map((m) => {
        const info = CAT.modules.find((x) => x.id === m.id);
        return h('tr', {}, h('td', {}, h('span', { class: 'badge accent' }, m.n), ' ', tl(info?.title)), h('td', {}, h('a', { href: m.url, target: '_blank', rel: 'noopener noreferrer' }, m.url)));
      })))));
  });
}

// ── Jobs ─────────────────────────────────────────────────────────────────────

/** A button that runs one server-side command, with its output streaming underneath. */
function jobPanel(kind, label, onDone) {
  const wrap = h('div', { style: 'margin-top:10px' });
  const status = h('div', { class: 'status-line' });
  const log = h('div', { class: 'log hidden' });
  const button = h('button', { class: 'btn primary', type: 'button', onclick: start }, label);
  wrap.append(h('div', { class: 'btn-row' }, button, status), log);
  const paint = () => {
    const j = S.jobs[kind];
    if (!j) return;
    log.classList.remove('hidden');
    log.replaceChildren(...j.lines.map((l) => h('div', { class: l.startsWith('$ ') ? 'cmd' : l.startsWith('! ') || /✗|FAIL/.test(l) ? 'err' : /✓|PASS/.test(l) ? 'ok' : '' }, l)));
    log.scrollTop = log.scrollHeight;
    status.replaceChildren(j.done
      ? h('span', { class: `badge ${j.code === 0 ? 'ok' : 'bad'}` }, j.code === 0 ? t('job.ok') : t('job.failed', { c: j.code }))
      : h('span', { class: 'inline' }, h('span', { class: 'spinner' }), t('job.running')));
    button.disabled = !j.done;
    if (j.done) button.textContent = t('job.again');
  };
  async function start() {
    button.disabled = true;
    try {
      const { id } = await api('/api/jobs', { kind, dir: S.stackDir });
      S.jobs[kind] = { id, lines: [], next: 0, done: false, code: null };
      paint();
      for (;;) {
        const j = S.jobs[kind];
        const r = await api(`/api/jobs/${id}?from=${j.next}`);
        j.lines.push(...r.lines);
        j.next = r.next;
        j.done = r.done;
        j.code = r.code;
        if (!wrap.isConnected) { if (r.done) break; } else paint();
        if (r.done) break;
        await new Promise((res) => setTimeout(res, 600));
      }
      if (onDone) onDone();
    } catch (err) {
      status.replaceChildren(h('span', { class: 'badge bad' }, err.message));
      button.disabled = false;
    }
  }
  paint();
  return wrap;
}

// ── Start ────────────────────────────────────────────────────────────────────

function applyLang() {
  document.documentElement.lang = S.lang;
  document.querySelectorAll('[data-t]').forEach((el) => (el.textContent = t(el.dataset.t)));
  $('#lang').value = S.lang;
}

async function boot() {
  restore();
  const params = new URLSearchParams(location.search);
  if (params.get('t')) {
    S.token = params.get('t');
    save();
    // Out of the address bar, so a screenshot or a shared screen does not show it.
    history.replaceState(null, '', '/');
  }
  applyLang();
  $('#lang').addEventListener('change', (e) => { S.lang = e.target.value; save(); applyLang(); go(S.step); });
  try {
    CAT = await api('/api/catalogue');
  } catch (err) {
    $('#content').replaceChildren(h('div', { class: 'callout bad' }, err.message));
    return;
  }
  if (S.form.modules.length > 0 || S.form.customer) await runPreview();
  go(STEPS.some((s) => s.id === S.step) ? S.step : 'welcome');
}

boot();
