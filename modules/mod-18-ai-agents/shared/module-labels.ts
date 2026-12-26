import { msg } from './i18n.js';

/**
 * What a person calls each module of the stack: in the form, on the
 * connectors screen, in the reason a run gives. One table, so the module an
 * event comes from is called what its actions are called. English here, like
 * every text; the screen shows it in its reader's language.
 */
export const MODULE_LABELS = {
  'inventory-management': msg('Inventory'),
  'invoice-billing': msg('Invoices'),
  'employee-directory': msg('Employees'),
  'procurement-tracker': msg('Purchasing'),
  'reporting-suite': msg('Reports'),
  'crm-lite': msg('CRM'),
  'time-tracking': msg('Time tracking'),
  'support-tickets': msg('Support'),
  offers: msg('Offers'),
  'subsidies-funds': msg('Subsidies'),
  'orders-delivery': msg('Orders'),
  'ai-agents': msg('AI agents'),
};
