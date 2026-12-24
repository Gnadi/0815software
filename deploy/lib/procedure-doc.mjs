/**
 * VERFAHRENSDOKUMENTATION.md of a stack: the technical half of the procedure
 * documentation the GoBD ask of whoever keeps books by machine (Rz. 151–155).
 *
 * Written from the plan, so it names the modules, versions and settings this
 * customer really runs, and is written anew with every provision — which is why
 * the company's own half (who does what, who checks) is a separate file the
 * company keeps: docs/VERFAHRENSDOKUMENTATION.md is its template.
 *
 * In German: the reader is the customer's tax adviser and the tax office.
 *
 * Every sentence here states what code does. Changing the behaviour of a
 * module named below means changing its entry.
 */

/** What a module or service adds to the books, and what keeps it unaltered. */
const RECORDS = {
  'mod-04-invoice-billing': [
    'Ausgangsrechnungen, Stornorechnungen, Teilgutschriften, Mahnungen; Eingangsrechnungen (Belege der Lieferanten); Zahlungen und SEPA-Zahlungsläufe; Buchungsexport für DATEV und BMD.',
    [
      'Eine Rechnung bekommt ihre Nummer beim Ausstellen und ist ab dann nicht mehr änderbar; berichtigt wird nur durch Storno oder Gutschrift mit eigener Nummer.',
      'Verkäufer und Käufer werden beim Ausstellen in die Rechnung kopiert. Jede ausgelieferte Datei (PDF, XRechnung, ZUGFeRD, ebInterface) wird bei der ersten Auslieferung mit SHA-256 gespeichert und danach unverändert ausgegeben (`issued_documents`); die Datenbank lehnt Ändern und Löschen ab.',
      'Eine Eingangsrechnung wird als Originaldatei zum Beleg gespeichert, sofern sie beim Erfassen hochgeladen wird oder aus dem Postfach kam (`bill_documents`); auch hier lehnt die Datenbank Ändern und Löschen ab. Ein Beleg mit Original lässt sich nur stornieren, nicht löschen.',
      'Dokumente aus dem Postfach werden erst durch die Erfassung einer Person zum Beleg. Was beiseitegelegt oder nicht erfasst wurde, ist kein Beleg und wird nach der eingestellten Frist gelöscht; wer beiseitegelegt hat und warum, steht dabei.',
      'Zahlungen werden nicht überschrieben, sondern durch eine Gegenbuchung mit Grund und Person zurückgenommen. Ein Zahlungslauf friert Konto, Empfänger und Beträge ein.',
      'Entwürfe sind keine Belege, haben keine Nummer und können gelöscht werden.',
    ],
  ],
  'mod-07-storefront': [
    'Bestellungen des Webshops, Erstattungen.',
    ['Preise, Steuersätze und Anschrift werden bei der Bestellung in diese kopiert. Status und Erstattungen sind eine fortlaufende Historie mit Person und Zeitpunkt.'],
  ],
  'mod-13-offers': [
    'Angebote und deren Annahme.',
    ['Ein versandtes Angebot wird nicht mehr geändert, sondern durch eine Revision ersetzt; die Vorgängerin bleibt erhalten.'],
  ],
  'mod-17-orders-delivery': [
    'Aufträge und Lieferscheine.',
    ['Bestätigung, Lieferung und Abrechnung stehen in einer fortlaufenden Historie. Was abgerechnet ist, kommt aus der Rechnung und wird nicht von Hand gesetzt.'],
  ],
  'mod-03-inventory-management': [
    'Lagerbewegungen und Bestände.',
    ['Der Bestand ist die Summe der Bewegungen. Eine Bewegung wird nicht geändert; ein Fehler wird durch eine Korrekturbewegung berichtigt.'],
  ],
  'mod-06-procurement-tracker': [
    'Bestellungen beim Lieferanten, Freigaben, Wareneingänge.',
    ['Freigaben und Wareneingänge sind fortlaufende Aufzeichnungen; ein Wareneingang wird durch eine Korrektur berichtigt.'],
  ],
  'mod-11-time-tracking': [
    'Arbeitszeiten, Abwesenheiten, Spesen.',
    ['Eine Änderung an einer erfassten Zeit wird mit altem und neuem Wert, Person und Zeitpunkt aufgezeichnet. Genehmigte Spesen halten die bei der Einreichung geltenden Sätze fest.'],
  ],
  'mod-09-document-management': [
    'Dokumente mit Versionen.',
    ['Eine neue Fassung ersetzt keine alte: Versionen werden fortlaufend nummeriert. Die Aufbewahrung richtet sich nach den dort eingestellten Fristen.'],
  ],
  'ps-06-file-storage': [
    'Zweitkopien: ausgestellte Dokumente aus der Rechnungsstellung und Dokumente aus der Dokumentenverwaltung, soweit diese Programme eingesetzt sind.',
    [
      'Ein ausgestelltes Dokument wird nach dem Ausstellen übertragen und mit dem SHA-256 des Originals verglichen; was nicht ankam, wird alle fünf Minuten nachgereicht und in der Rechnungsliste gemeldet.',
      'Es wird mit dem letzten Tag seiner Aufbewahrungsfrist abgelegt: Ende des Kalenderjahres des Dokuments plus acht Jahre bei Sitz in Deutschland, sieben in Österreich, sonst zehn. Bis dahin lehnen Dienst und Datenbank Überschreiben und Löschen ab, auch für die Verwaltung; der Tag lässt sich nur verlängern. Ein Dokument der Dokumentenverwaltung wird ebenso gehalten, wenn es dort eine Aufbewahrungsklasse hat.',
      'Das schützt nicht vor jemandem mit Zugriff auf den Server oder seine Datenträger. Maßgeblich ist das Original in dem Programm, aus dem die Kopie stammt.',
    ],
  ],
  'ps-07-audit-log': [
    'Protokoll der Vorgänge über alle Module.',
    ['Die Einträge sind über Hashwerte verkettet; eine nachträgliche Änderung fällt bei der Prüfung (`/api/verify`) auf.'],
  ],
  'ps-10-number': ['Rechnungsnummern.', ['Eine Stelle vergibt die Nummern lückenlos und in einer Transaktion.']],
  'ps-12-banking': [
    'Kontoauszüge, an die Bank übertragene Zahlungsdateien.',
    ['Übertragungen und ihr Ergebnis sind eine fortlaufende Aufzeichnung; die Datei, die die Bank bekam, bleibt gespeichert.'],
  ],
};

/** RETENTION_SETTINGS in the words of this document; a setting without an entry fails the test. */
const DELETED = {
  AUTH_EVENT_RETENTION_DAYS: 'Anmeldeprotokoll mit IP-Adressen',
  WORKFLOW_RETENTION_DAYS: 'beendete Abläufe und zugestellte Ereignisse',
  MESSAGE_RETENTION_DAYS: 'versandte Nachrichten mit ihrem Text (die Belege selbst bleiben in ihrem Modul)',
  AUDIT_RETENTION_DAYS: 'Protokoll der Vorgänge; 0 bewahrt es unbefristet auf',
};

export const PROCEDURE_DOC = 'VERFAHRENSDOKUMENTATION.md';

const hasRecords = (id) => RECORDS[id] !== undefined;

/** @param plan a planned stack; @param retention RETENTION_SETTINGS of provision.mjs */
export function renderProcedureDoc(plan, retention) {
  const parts = [
    ...plan.modules.map(({ mod, url }) => ({ id: mod.id, name: `${mod.n} ${mod.title}`, where: url })),
    ...plan.services.map(({ service }) => ({ id: service.id, name: `${service.n} ${service.label}`, where: 'intern' })),
  ];
  const kept = parts.filter((p) => hasRecords(p.id));
  const others = parts.filter((p) => !hasRecords(p.id));
  const deleting = retention.filter((r) => plan.services.some(({ service }) => service.id === r.service));
  const version = plan.images ? `Release ${plan.images.version}` : 'aus dem Quelltext gebaut (Stand: Commit der Installation)';
  const sso = plan.modules.some(({ mod }) => mod.constraints.supportsSso);

  return `# Verfahrensdokumentation — technischer Teil

**${plan.customer}** · erzeugt am ${plan.generatedAt.slice(0, 10)} von \`deploy/provision.mjs\` · ${version}

Diese Datei beschreibt die eingesetzte Software so, wie sie für diesen Betrieb
eingerichtet ist. Sie wird bei jeder Änderung der Zusammenstellung neu
geschrieben — **nicht von Hand ändern**, sondern die alte Fassung mit ihrem Datum
aufbewahren: Die Verfahrensdokumentation muss für jeden Zeitraum vorliegen,
aus dem noch Belege aufzubewahren sind.

Sie ist nur die eine Hälfte. Wer im Betrieb welchen Beleg annimmt, prüft und
freigibt, steht im organisatorischen Teil, den der Betrieb selbst führt; die
Vorlage dafür ist \`docs/VERFAHRENSDOKUMENTATION.md\` im Quelltext. Ob beide
zusammen genügen, beurteilt die steuerliche Beratung.

## 1. Eingesetzte Programme mit steuerlich bedeutsamen Daten

${kept
  .map(({ id, name, where }) => {
    const [what, how] = RECORDS[id];
    return `### ${name}${where === 'intern' ? '' : ` (<${where}>)`}

${what}

${how.map((line) => `- ${line}`).join('\n')}`;
  })
  .join('\n\n')}
${kept.length === 0 ? '\nKeines der gewählten Programme führt steuerlich bedeutsame Aufzeichnungen.\n' : ''}
${others.length > 0 ? `Außerdem laufen: ${others.map((p) => p.name).join(', ')}.` : ''}

## 2. Benutzer und Rechte

- ${sso ? 'Mitarbeiter melden sich mit einem persönlichen Konto an (PS-01 Identity). Je Modul gilt eine der Stufen „ansehen“, „bearbeiten“, „verwalten“; der Server prüft sie bei jedem Zugriff.' : 'Die Module dieses Betriebs haben eine eigene Anmeldung.'}
- Zusätzlich hat jedes Modul ein lokales Verwaltungskonto (\`admin\`). Es ist für die Einrichtung gedacht: Im laufenden Betrieb verwendet, weist es keine Person aus.
- Jedes Modul zeichnet jede Änderung mit Person, Zeitpunkt und betroffener Stelle auf (\`change_log\`).

## 3. Datenhaltung und Sicherung

- Jedes Programm hält seine Daten in einer eigenen SQLite-Datenbank auf dem Server des Betriebs (\`https://${plan.domain}\`).
- Die Sicherung läuft täglich über \`backup.sh\` bzw. \`deploy/backup.mjs\`, sofern der Zeitplan eingerichtet ist: alle Datenbanken und Dateien, verschlüsselt, an die in \`backup.env\` genannten Ziele. Wie viele Tages-, Wochen- und Monatsstände bleiben, steht ebenfalls dort.
- \`backup.sh verify\` holt den jüngsten Stand vom Ziel und prüft ihn. Ergebnis und Datum gehören in den organisatorischen Teil.

## 4. Automatisches Löschen

${
  deleting.length === 0
    ? 'In diesem Betrieb löscht kein Dienst von selbst.'
    : `Rechnungen, Belege und Zahlungen löscht kein Programm von selbst. Nach Fristen, die in \`.env\` stehen und dort geändert werden können, werden gelöscht:

| Was | Tage bei der Einrichtung | Einstellung |
| --- | --- | --- |
${deleting.map((r) => `| ${DELETED[r.name]} | ${plan.settings?.[r.name] ?? r.days} | \`${r.name}\` |`).join('\n')}

Einzelne Dienste räumen außerdem eigene technische Aufzeichnungen auf (etwa
Anfragen an KI-Modelle oder das Protokoll gelesener Dokumente); Belege sind
nicht darunter.`
}

Zum Vergleich die gesetzlichen Fristen für Buchungsbelege: in Deutschland acht
Jahre (§ 147 AO, § 14b UStG), in Österreich sieben (§ 132 BAO), jeweils ab dem
Ende des Kalenderjahres. Zählt der Betrieb eine der Aufzeichnungen oben zu
seinen Büchern, muss ihre Frist mindestens so lang sein.

## 5. Zugriff der Finanzverwaltung

- Mittelbar oder unmittelbar: ein Konto mit der Stufe „ansehen“ zeigt alle Daten eines Moduls, ohne dass etwas geändert werden kann.
- Datenträgerüberlassung: ${
    plan.modules.some(({ mod }) => mod.id === 'mod-04-invoice-billing')
      ? 'die Rechnungsstellung exportiert Buchungen für DATEV und BMD; die E-Rechnungen liegen im strukturierten Originalformat.'
      : 'die Datenbankdateien aus der Sicherung sind SQLite, ein offen dokumentiertes Format.'
  }
- Eine Schnittstelle im Format DSFinV-K oder GDPdU/GoBD-Beschreibungsstandard gibt es nicht.
`;
}
