// The demo's module selection, and the copy that goes with it. Read by
// serve.mjs (which boots it) and by the website's /demo page (which lists it),
// so the two cannot name different apps or ports.

export const HUB_PORT = 4400;

// The subset is a list of registry ids; everything structural — label, port,
// which Platform Services to boot, whether the app does SSO — is derived from
// modules/registry.json, so the demo cannot drift from the modules.
export const SELECTION = [
  'mod-16-mosaic',
  'mod-15-workspace',
  'mod-10-crm-lite',
  'mod-13-offers',
  'mod-04-invoice-billing',
  'mod-11-time-tracking',
  'mod-12-support-tickets',
  'mod-09-document-management',
];

/** Demo-only narrative copy, keyed by registry id. */
export const BLURBS = {
  'mod-16-mosaic': 'The other modules themselves, tiled side by side.',
  'mod-15-workspace': 'One board of live widgets over the other modules.',
  'mod-10-crm-lite': 'Deals in a pipeline; each one can become a quote.',
  'mod-13-offers': 'Quotes a customer accepts online.',
  'mod-04-invoice-billing': 'Bills the accepted quote — one click, five services.',
  'mod-11-time-tracking': 'Hours against projects, planned from accepted quotes.',
  'mod-12-support-tickets': 'Tickets with AI-drafted replies.',
  'mod-09-document-management': 'Files a contract, finds it by full-text search.',
};


/** Demo ports keep the module/service number: 3013 → 4413, 4001 → 4301. */
export const demoModulePort = (mod) => HUB_PORT + (mod.defaultPort - 3000);
