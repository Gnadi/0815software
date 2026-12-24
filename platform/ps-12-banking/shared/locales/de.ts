import type { Catalog } from '../i18n.js';

/** What this service writes to people (docs/LANGUAGES.md). */
export default {
  messages: {
    'Bank connection': 'Bankverbindung',
    'Date': 'Datum',
    'EBICS HIA Letter': 'EBICS HIA-Brief',
    'EBICS INI Letter': 'EBICS INI-Brief',
    'EBICS version': 'EBICS-Version',
    'Electronic signature key': 'Öffentlicher Schlüssel für die elektronische Unterschrift',
    'Electronic signature key — the key that authorises payments': 'Schlüssel für die elektronische Unterschrift – er gibt Zahlungen frei',
    'Encryption key': 'Öffentlicher Verschlüsselungsschlüssel',
    'Exponent': 'Exponent',
    'Host ID': 'Host-ID',
    'I confirm the above keys are mine and request their activation for the EBICS access named above.': 'Ich bestätige die obigen öffentlichen Schlüssel für meinen EBICS-Zugang und bitte um deren Freischaltung.',
    'Identification and authentication key': 'Öffentlicher Authentifikationsschlüssel',
    'Identification, authentication and encryption keys': 'Identifikations-, Authentifikations- und Verschlüsselungsschlüssel',
    'Modulus': 'Modulus',
    'Partner ID (customer)': 'Kunden-ID',
    'Place, date': 'Ort, Datum',
    'SHA-256 hash': 'Hashwert (SHA-256)',
    'Signature of the account holder': 'Unterschrift des Kontoinhabers',
    'User ID (subscriber)': 'Teilnehmer-ID',
  },
  server: {},
} satisfies Catalog;
