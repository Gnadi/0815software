import { BaseClient } from './http.js';
import type { InvoiceExtraction, ReadInvoiceInput } from './types.js';

/** Client for PS-15 Document Reading (default port 4015), for a module granted `read`. */
export class DocumentReadingClient extends BaseClient {
  /**
   * Read a supplier invoice into fields: an e-invoice exactly, a generated
   * PDF or text by its labels, a scan only by a vision model through PS-04 —
   * without one it is refused, never invented. A proposal for a person to
   * check; nothing is saved.
   */
  readInvoice(input: ReadInvoiceInput): Promise<InvoiceExtraction> {
    return this.apiPost<InvoiceExtraction>('/api/read/invoice', input);
  }
}
