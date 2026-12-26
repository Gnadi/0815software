import type { Catalog } from '../i18n.js';

/**
 * The module's own texts (docs/LANGUAGES.md). Written by hand; `npm run messages -- --write` keeps the keys.
 * The module's name is still the English one: give it its German name here.
 */
export default {
  messages: {
    'SHOW ALL ITEMS': 'ALLE EINTRÄGE ANZEIGEN',
    'Item{#log}': 'Eintrag',
    'archive{#log}': 'archivieren',
    'ARCHIVE': 'ARCHIVIEREN',
    'ITEMS': 'EINTRÄGE',
    'Items': 'Einträge',
    'MANAGE': 'VERWALTEN',
    'Notes': 'Notizen',
    'Nothing here yet.': 'Noch keine Einträge.',
    'REOPEN': 'WIEDER ÖFFNEN',
    'Something went wrong': 'Das hat nicht geklappt',
    'Title': 'Titel',
    'Updated': 'Geändert',
    'VIEW': 'ANSEHEN',
    '{{TITLE_QUOTED}}': '{{TITLE_QUOTED}}',
  },
  server: {
    'Search entries': 'Einträge suchen',
    'Entry with its history': 'Eintrag mit Verlauf',
    'ARCHIVED': 'ARCHIVIERT',
    'An archived item cannot be changed': 'Ein archivierter Eintrag kann nicht mehr geändert werden',
    'Cannot move an item from {status} to {to}': 'Ein Eintrag kann nicht von „{status}“ zu „{to}“ wechseln',
    'DONE': 'ERLEDIGT',
    'Item not found': 'Den Eintrag gibt es nicht',
    'Items': 'Einträge',
    'Notes must be text (max 4000 characters)': 'Notizen müssen Text sein (höchstens 4000 Zeichen)',
    'OPEN': 'OFFEN',
    'Open': 'Offen',
    'Open items': 'Offene Einträge',
    'Title is required (max 200 characters)': 'Ein Titel ist erforderlich (höchstens 200 Zeichen)',
    'items': 'Einträge',
    'not archived': 'nicht archiviert',
  },
} satisfies Catalog;
