import type { SubjectRules } from './subject-export.js';

/**
 * What each table says about a person who asks for their data
 * (server/subject-export.ts, docs/SUBJECT-EXPORT.md). Customers
 * and orders are example data unless a company keeps its own here.
 */
export function subjectRules(): SubjectRules {
  return {
    holds: 'Customers with their name and address of contact, and orders by the customer\'s name — example data unless the company keeps its own here. Of staff: who changed what.',
    tables: {
      customers: { heading: 'Customer record', person: 'email', names: 'name', show: 'id name email company country status signed_up' },
      // An order names its customer in words only, and two customers can share a name: found by name, for a human to decide.
      orders: { heading: 'Orders', show: 'id order_no customer product quantity total status ordered_at' },
      products: { none: 'articles for sale', notPersonal: 'name' },
    },
  };
}
