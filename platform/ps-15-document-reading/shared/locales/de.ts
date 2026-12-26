import type { Catalog } from '../i18n.js';

/** What this service writes to people (docs/LANGUAGES.md). */
export default {
  messages: {
    'An IBAN is printed but its check digits do not hold — type it from the invoice and compare': 'Auf der Rechnung steht eine IBAN, deren Prüfziffern nicht stimmen – bitte von der Rechnung abtippen und vergleichen',
    'Net {net} + tax {tax} is not the gross {gross}': 'Netto {net} + Steuer {tax} ergibt nicht brutto {gross}',
    'Not on the document or not readable: {fields}': 'Nicht im Dokument oder nicht lesbar: {fields}',
    'Only {payable} of {gross} is still to pay — something was prepaid or deducted': 'Von {gross} sind nur noch {payable} zu zahlen – etwas wurde angezahlt oder abgezogen',
    'The IBAN {iban} fails its check digits — do not pay to it before comparing with the document': 'Die Prüfziffern der IBAN {iban} stimmen nicht – bitte erst mit dem Dokument vergleichen, dann bezahlen',
    'The due date is before the invoice date': 'Das Fälligkeitsdatum liegt vor dem Rechnungsdatum',
    'The invoice is in {currency}, not EUR': 'Die Rechnung lautet auf {currency}, nicht auf EUR',
    'The invoice names more than one bank account — the first one was taken': 'Auf der Rechnung steht mehr als eine Bankverbindung – übernommen wurde die erste',
    'The lines add up to {sum} net, the invoice says {net} — an allowance or charge on the whole invoice?': 'Die Positionen ergeben netto {sum}, auf der Rechnung steht {net} – ein Nachlass oder Zuschlag auf die ganze Rechnung?',
    'The model read {value} as {field}, the label on the invoice says {label} — compare before paying': 'Das Modell hat als {field} {value} gelesen, auf der Rechnung steht {label} – bitte vor dem Bezahlen vergleichen',
    'The model read {value} as {field}, which is not on the document — left empty, type it from the invoice': 'Das Modell hat als {field} {value} gelesen, das steht aber nicht im Dokument – das Feld bleibt leer, bitte von der Rechnung abtippen',
    'The model read {value} as {field}, which is your own — left empty, type it from the invoice': 'Das Modell hat als {field} {value} gelesen, das ist aber Ihre eigene – das Feld bleibt leer, bitte von der Rechnung abtippen',
    'This is a credit note, not an invoice — it is money owed to you': 'Das ist eine Gutschrift, keine Rechnung – das Geld steht Ihnen zu',
    'This reads as a credit note, not an invoice — it is money owed to you': 'Das liest sich wie eine Gutschrift, nicht wie eine Rechnung – das Geld steht Ihnen zu',
  },
  server: {
    'IBAN': 'IBAN',
    'amount to pay': 'Zahlbetrag',
    'due date': 'Fälligkeitsdatum',
    'gross amount': 'Bruttobetrag',
    'invoice date': 'Rechnungsdatum',
    'invoice number': 'Rechnungsnummer',
    'net amount': 'Nettobetrag',
    'tax': 'Steuerbetrag',
  },
} satisfies Catalog;
