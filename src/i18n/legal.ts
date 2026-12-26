/**
 * The imprint and the privacy policy, in both languages.
 *
 * In a file of its own because it is a legal text, read and changed as a
 * whole: what the site stores or sends has to be said here, in German as well
 * as in English (`deploy/test/site-legal.test.ts` compares the two, and the
 * storage keys the site really writes).
 */

type Section = { id: string; name: string; h: string; p: string[] };

const PRIVACY_EN: Section[] = [
  {
    id: 'form',
    name: 'Contact form',
    h: 'Contact form.',
    p: [
      'When you use the contact form, we process the data you enter: your name, email address, company (optional), and your message. We use it for exactly one purpose — answering your request and, where it leads to one, preparing a project. The legal basis is Art. 6(1)(b) GDPR (steps prior to entering into a contract) and Art. 6(1)(f) GDPR (our legitimate interest in responding to inquiries). You do not have to give us this data, but without it we cannot answer.',
      'Submissions are delivered to our inbox via Resend (Resend, Inc., USA), which acts as our email processor. Transfers to the USA are safeguarded by the EU Standard Contractual Clauses. We keep correspondence for as long as needed to handle your request, and beyond that only where statutory retention duties (e.g. tax law) require it.',
      'To keep the form from being flooded, the server remembers the IP address of a submission for about ten minutes, in memory only.',
    ],
  },
  {
    id: 'hosting',
    name: 'Hosting',
    h: 'Hosting & server logs.',
    p: [
      'This site is hosted by Vercel Inc. (USA). When you visit, Vercel technically processes your IP address and standard request metadata (time, requested URL, user agent) to deliver the pages and keep the service secure — Art. 6(1)(f) GDPR. Transfers are covered by the EU Standard Contractual Clauses. We do not merge these logs with any other data.',
    ],
  },
  {
    id: 'stats',
    name: 'Analytics',
    h: 'Visitor statistics & page speed.',
    p: [
      'We use Vercel Web Analytics and Vercel Speed Insights (Vercel Inc., USA, acting as our processor) to see how many people visit which pages and how fast those pages load. Both work without cookies and without storing anything in your browser. They record the page visited, referrer, browser, operating system, device type and country, plus performance figures such as load time (Core Web Vitals). Visits are counted without a persistent identifier and cannot be followed across other websites or over several days.',
      'The legal basis is Art. 6(1)(f) GDPR: our legitimate interest in keeping the site fast and knowing which content is read. Transfers to the USA are covered by the EU Standard Contractual Clauses. We use the figures only in aggregate and do not combine them with the contact form data. If you object, one email to the address above is enough.',
    ],
  },
  {
    id: 'storage',
    name: 'In your browser',
    h: 'No cookies. No advertising. No third-party fonts.',
    p: [
      'This site sets no cookies and runs no advertising or cross-site tracking scripts. Fonts are served from our own host — no requests go to Google or any other font CDN.',
      'Two values are stored in your browser, and never leave it. Once you choose a language (EN/DE), localStorage keeps that choice under “lang” until you delete it in your browser settings. Once you close the notice on the start page, sessionStorage keeps that under “showcase-notice”, so that it does not come back on every page; it is gone when you close the tab.',
    ],
  },
  {
    id: 'rights',
    name: 'Your rights',
    h: 'Your rights.',
    p: [
      'Under the GDPR you have the right to access, rectification, erasure, restriction of processing, data portability, and objection (Art. 15–21 GDPR). Where processing is based on legitimate interest, you may object at any time. To exercise any of these rights, one email to the address above is enough.',
      'You also have the right to lodge a complaint with a supervisory authority — in Austria, the Datenschutzbehörde (dsb.gv.at).',
    ],
  },
];

const PRIVACY_DE: Section[] = [
  {
    id: 'form',
    name: 'Kontaktformular',
    h: 'Kontaktformular.',
    p: [
      'Wenn Sie das Kontaktformular verwenden, verarbeiten wir die Daten, die Sie eingeben: Name, E-Mail-Adresse, Firma (freiwillig) und Ihre Nachricht. Wir verwenden sie zu genau einem Zweck: um Ihre Anfrage zu beantworten und, falls eines daraus wird, ein Projekt vorzubereiten. Rechtsgrundlagen sind Art. 6 Abs. 1 lit. b DSGVO (vorvertragliche Maßnahmen) und Art. 6 Abs. 1 lit. f DSGVO (unser berechtigtes Interesse, Anfragen zu beantworten). Sie müssen uns diese Daten nicht geben, ohne sie können wir aber nicht antworten.',
      'Die Nachrichten werden über Resend (Resend, Inc., USA) an unser Postfach zugestellt; Resend ist dabei unser Auftragsverarbeiter. Die Übermittlung in die USA ist durch die EU-Standardvertragsklauseln abgesichert. Wir bewahren den Schriftverkehr so lange auf, wie es für Ihre Anfrage nötig ist, darüber hinaus nur, soweit gesetzliche Aufbewahrungspflichten (z. B. aus dem Steuerrecht) es verlangen.',
      'Damit das Formular nicht mit Nachrichten überflutet wird, merkt sich der Server die IP-Adresse einer Einsendung etwa zehn Minuten lang, ausschließlich im Arbeitsspeicher.',
    ],
  },
  {
    id: 'hosting',
    name: 'Hosting',
    h: 'Hosting und Server-Protokolle.',
    p: [
      'Diese Website wird von Vercel Inc. (USA) gehostet. Bei Ihrem Besuch verarbeitet Vercel technisch bedingt Ihre IP-Adresse und übliche Angaben zur Anfrage (Zeitpunkt, aufgerufene Adresse, Browserkennung), um die Seiten auszuliefern und den Dienst sicher zu halten (Art. 6 Abs. 1 lit. f DSGVO). Die Übermittlung ist durch die EU-Standardvertragsklauseln abgesichert. Wir führen diese Protokolle nicht mit anderen Daten zusammen.',
    ],
  },
  {
    id: 'stats',
    name: 'Statistik',
    h: 'Besucherstatistik und Ladezeiten.',
    p: [
      'Wir verwenden Vercel Web Analytics und Vercel Speed Insights (Vercel Inc., USA, als unser Auftragsverarbeiter), um zu sehen, wie viele Menschen welche Seiten besuchen und wie schnell diese laden. Beide kommen ohne Cookies aus und speichern nichts in Ihrem Browser. Erfasst werden die besuchte Seite, die verweisende Seite, Browser, Betriebssystem, Gerätetyp und Land sowie Messwerte wie die Ladezeit (Core Web Vitals). Besuche werden ohne dauerhafte Kennung gezählt und lassen sich weder über andere Websites noch über mehrere Tage verfolgen.',
      'Rechtsgrundlage ist Art. 6 Abs. 1 lit. f DSGVO: unser berechtigtes Interesse, die Seite schnell zu halten und zu wissen, welche Inhalte gelesen werden. Die Übermittlung in die USA ist durch die EU-Standardvertragsklauseln abgesichert. Wir verwenden die Zahlen nur zusammengefasst und verbinden sie nicht mit den Daten aus dem Kontaktformular. Wenn Sie widersprechen möchten, genügt eine E-Mail an die oben genannte Adresse.',
    ],
  },
  {
    id: 'storage',
    name: 'In Ihrem Browser',
    h: 'Keine Cookies. Keine Werbung. Keine fremden Schriften.',
    p: [
      'Diese Website setzt keine Cookies und verwendet weder Werbung noch Skripte, die Sie über andere Websites verfolgen. Die Schriften kommen von unserem eigenen Server; es gehen keine Anfragen an Google oder einen anderen Schriftenanbieter.',
      'Zwei Werte werden in Ihrem Browser gespeichert und verlassen ihn nie. Wenn Sie eine Sprache wählen (EN/DE), merkt sich der localStorage diese Wahl unter „lang“, bis Sie sie in den Browsereinstellungen löschen. Wenn Sie den Hinweis auf der Startseite schließen, merkt sich der sessionStorage das unter „showcase-notice“, damit er nicht auf jeder Seite wiederkommt; der Wert ist weg, sobald Sie den Tab schließen.',
    ],
  },
  {
    id: 'rights',
    name: 'Ihre Rechte',
    h: 'Ihre Rechte.',
    p: [
      'Nach der DSGVO haben Sie das Recht auf Auskunft, Berichtigung, Löschung, Einschränkung der Verarbeitung, Datenübertragbarkeit und Widerspruch (Art. 15–21 DSGVO). Beruht eine Verarbeitung auf berechtigtem Interesse, können Sie jederzeit widersprechen. Für jedes dieser Rechte genügt eine E-Mail an die oben genannte Adresse.',
      'Außerdem können Sie sich bei einer Aufsichtsbehörde beschweren, in Österreich bei der Datenschutzbehörde (dsb.gv.at).',
    ],
  },
];

/** What the privacy page renders; the keys below carry the same text to the language switch. */
export const PRIVACY_SECTIONS = PRIVACY_EN;

function keysOf(sections: Section[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of sections) {
    out[`privacy.${s.id}.name`] = s.name;
    out[`privacy.${s.id}.h`] = s.h;
    s.p.forEach((text, i) => (out[`privacy.${s.id}.p${i}`] = text));
  }
  return out;
}

export const LEGAL: Record<'en' | 'de', Record<string, string>> = {
  en: {
    ...keysOf(PRIVACY_EN),
    'privacy.rail': 'Privacy',
    'privacy.eyebrow': 'DIN 0815/R6 · PRIVACY POLICY',
    'privacy.heading': 'Privacy.',
    'privacy.lead': 'What we process, why, and for how long — in plain language. The short version: no cookies, no advertising, no cross-site tracking. Beyond anonymous visit and speed statistics, we only process what you send us.',
    'privacy.controller': 'Controller',
    'legal.name': 'OPERATOR',
    'legal.form': 'LEGAL FORM',
    'legal.address': 'ADDRESS',
    'legal.register': 'COMMERCIAL REGISTER',
    'legal.vat': 'VAT IDENTIFICATION NO.',
    'legal.management': 'MANAGEMENT',
    'legal.authority': 'TRADE AUTHORITY / CHAMBER',
    'legal.content': 'RESPONSIBLE FOR CONTENT',
    'legal.email': 'EMAIL',
    'legal.pending': 'There is no company behind 0815software yet: it is a personal idea and a showcase. The details in brackets are placeholders until the operator of this site is defined.',
    'imprint.rail': 'Imprint',
    'imprint.eyebrow': 'DIN 0815/R5 · IMPRINT',
    'imprint.heading': 'Imprint.',
    'imprint.lead': 'Legal disclosure under Austrian law (§ 5 ECG, § 25 MedienG).',
    'imprint.operator': 'Operator',
    'imprint.disclaimer': 'Disclaimer',
    'imprint.content.h': 'Liability for content.',
    'imprint.content.p': 'The contents of this website have been prepared with care. We cannot, however, guarantee that they are accurate, complete or up to date. We are responsible for our own content under the general laws.',
    'imprint.links.h': 'Liability for links.',
    'imprint.links.p': 'Our site links to external websites whose content we have no influence over. The provider or operator of a linked page is responsible for what it says.',
    'contact.privacy': 'We use what you enter only to answer you: <a href="/privacy">privacy policy</a>.',
  },
  de: {
    ...keysOf(PRIVACY_DE),
    'privacy.rail': 'Datenschutz',
    'privacy.eyebrow': 'DIN 0815/R6 · DATENSCHUTZERKLÄRUNG',
    'privacy.heading': 'Datenschutz.',
    'privacy.lead': 'Was wir verarbeiten, warum und wie lange, in verständlicher Sprache. Kurz gesagt: keine Cookies, keine Werbung, kein Verfolgen über andere Websites. Außer anonymen Statistiken zu Besuchen und Ladezeiten verarbeiten wir nur, was Sie uns schicken.',
    'privacy.controller': 'Verantwortlicher',
    'legal.name': 'BETREIBER',
    'legal.form': 'RECHTSFORM',
    'legal.address': 'ANSCHRIFT',
    'legal.register': 'FIRMENBUCH',
    'legal.vat': 'UID-NUMMER',
    'legal.management': 'GESCHÄFTSFÜHRUNG',
    'legal.authority': 'GEWERBEBEHÖRDE / KAMMER',
    'legal.content': 'FÜR DEN INHALT VERANTWORTLICH',
    'legal.email': 'E-MAIL',
    'legal.pending': 'Hinter 0815software steht noch kein Unternehmen: Es ist eine persönliche Idee und ein Showcase. Die Angaben in Klammern sind Platzhalter, bis der Betreiber dieser Website festgelegt ist.',
    'imprint.rail': 'Impressum',
    'imprint.eyebrow': 'DIN 0815/R5 · IMPRESSUM',
    'imprint.heading': 'Impressum.',
    'imprint.lead': 'Offenlegung nach österreichischem Recht (§ 5 ECG, § 25 MedienG).',
    'imprint.operator': 'Betreiber',
    'imprint.disclaimer': 'Haftung',
    'imprint.content.h': 'Haftung für Inhalte.',
    'imprint.content.p': 'Die Inhalte dieser Website wurden sorgfältig erstellt. Für Richtigkeit, Vollständigkeit und Aktualität können wir dennoch keine Gewähr übernehmen. Für eigene Inhalte sind wir nach den allgemeinen Gesetzen verantwortlich.',
    'imprint.links.h': 'Haftung für Links.',
    'imprint.links.p': 'Unsere Website verweist auf fremde Websites, auf deren Inhalte wir keinen Einfluss haben. Für diese Inhalte ist der jeweilige Anbieter oder Betreiber verantwortlich.',
    'contact.privacy': 'Wir verwenden Ihre Angaben nur, um Ihnen zu antworten: <a href="/privacy">Datenschutzerklärung</a>.',
  },
};
