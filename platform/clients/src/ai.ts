import { BaseClient } from './http.js';
import type { ApprovedModel, ModelTier, ChatInput, ChatResult, ModelChatInput, ModelChatResult, EmbedResult, ExtractInvoiceInput, InvoiceExtraction, RagResult, RagSearchInput } from './types.js';

/** Client for PS-04 AI Platform (default port 4004). */
export class AiClient extends BaseClient {
  chat(input: ChatInput): Promise<ChatResult> {
    return this.apiPost<ChatResult>('/api/chat/completions', input);
  }

  /** The models the admin approved and that can be called now. */
  models(): Promise<{ models: ApprovedModel[] }> {
    return this.apiGet('/api/models');
  }

  /** The models of each class in the order a call by class tries them; an empty class is not set up. */
  tiers(): Promise<{ tiers: { tier: ModelTier; models: { id: number; label: string; kind: ApprovedModel['kind'] }[] }[] }> {
    return this.apiGet('/api/tiers');
  }

  /** Call an approved model or a class, with tools or an answer schema. The tool loop is the caller's. */
  chatWithModel(input: ModelChatInput): Promise<ModelChatResult> {
    return this.apiPost<ModelChatResult>('/api/chat/completions', input);
  }

  embed(input: { provider?: string; input: string | string[] }): Promise<EmbedResult> {
    return this.apiPost<EmbedResult>('/api/embeddings', input);
  }

  ragSearch(input: RagSearchInput): Promise<{ results: RagResult[] }> {
    return this.apiPost('/api/rag/search', input);
  }

  /** Ingest a single document into a collection; returns its assigned id. */
  ragIngest(collection: string, text: string): Promise<{ id: number }> {
    return this.apiPost('/api/rag/documents', { collection, text });
  }

  /** Run a bounded agent loop over a prompt template. */
  runAgent(input: { prompt_key?: string; goal: string; variables?: Record<string, unknown>; max_steps?: number }): Promise<{
    id: string;
    output: string;
    steps: number;
  }> {
    return this.apiPost('/api/agents/run', input);
  }

  /**
   * Read a supplier invoice into fields: an e-invoice exactly, a generated
   * PDF or text by labelled patterns, a scan only by a vision model. A
   * proposal for a person to check — nothing is saved.
   */
  extractInvoice(input: ExtractInvoiceInput): Promise<InvoiceExtraction> {
    return this.apiPost<InvoiceExtraction>('/api/extract/invoice', input);
  }
}
