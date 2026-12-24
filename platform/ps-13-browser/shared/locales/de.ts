import type { Catalog } from '../i18n.js';

/** What this service writes to people (docs/LANGUAGES.md). */
export default {
  messages: {
    'Screenshot {n}': 'Bildschirmfoto {n}',
  },
  server: {
    'Download “{label}”': '„{label}“ herunterladen',
    'Download “{label}” to {host}': '„{label}“ von {host} herunterladen',
    'Open {url} — this browser is signed in, and an address can carry away what was read there': '{url} öffnen – dieser Browser ist angemeldet, und über eine Adresse kann hinausgelangen, was dort gelesen wurde',
    'Pay or order: “{label}”': 'Bezahlen oder bestellen: „{label}“',
    'Pay or order: “{label}” to {host}': 'Bezahlen oder bestellen: „{label}“ bei {host}',
    'Send the form with “{label}”': 'Das Formular mit „{label}“ senden',
    'Send the form with “{label}” to {host}': 'Das Formular mit „{label}“ an {host} senden',
    'Upload “{name}” ({kb} KB) to {host}': '„{name}“ ({kb} KB) auf {host} hochladen',
  },
} satisfies Catalog;
