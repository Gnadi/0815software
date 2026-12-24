import type { AccessLevel } from './access';
import type { PageRequest } from './paging';
import type {
  ContactErasure,
  FieldError,
  MovementRow,
  Product,
  PurchaseOrder,
  PurchaseOrderDetail,
  StockRow,
  Supplier,
  Warehouse,
} from '../shared/types';
import { said, t } from './i18n';

export class ApiError extends Error {
  status: number;
  details: FieldError[];

  constructor(status: number, message: string, details: FieldError[] = []) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
    ...init,
  });
  if (!res.ok) {
    let message = t('Request failed ({status})', { status: res.status });
    let details: FieldError[] = [];
    try {
      const body = (await res.json()) as { error?: string; details?: FieldError[] };
      if (body.error) message = said(body.error);
      if (body.details) details = body.details.map((d) => ({ ...d, message: said(d.message) }));
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, message, details);
  }
  return (await res.json()) as T;
}

function post(values: Record<string, unknown>): RequestInit & { method: string } {
  return { method: 'POST', body: JSON.stringify(values) };
}

/** A list endpoint's page: its rows under their usual key, plus where the page sits. */
export type Paged<T> = T & { total: number; limit: number; offset: number };

export function pageQuery(page: PageRequest, params = new URLSearchParams()): URLSearchParams {
  params.set('limit', String(page.limit));
  params.set('offset', String(page.offset));
  return params;
}

export interface PoListRow extends PurchaseOrder {
  line_count: number;
  qty_ordered: number;
  qty_received: number;
}

/**
 * What the server says about signing in: with single sign-on the credentials
 * belong to PS-01 Identity, without it to this module's own admin account.
 */
/** `defaultCredentials`: the shipped admin login still works here — a development install. */
export type AuthMode = ({ sso: false } | { sso: true; org: string }) & { defaultCredentials: boolean };

export const api = {
  login: (username: string, password: string, otp?: string) =>
    request<{ ok: true; recovery_codes?: string[] }>('/api/login', post({ username, password, ...(otp ? { otp } : {}) })),
  logout: () => request<{ ok: true }>('/api/logout', { method: 'POST' }),
  /** Which credentials this deployment accepts — readable before signing in. */
  authMode: () => request<AuthMode>('/api/auth-mode'),
  me: () => request<{ username: string; access: AccessLevel }>('/api/me'),

  warehouses: () => request<{ warehouses: Warehouse[] }>('/api/warehouses'),
  suppliers: () => request<{ suppliers: Supplier[] }>('/api/suppliers'),
  saveWarehouse: (id: number | null, values: { code: string; name: string }) =>
    request<Warehouse>(id === null ? '/api/warehouses' : `/api/warehouses/${id}`, { method: id === null ? 'POST' : 'PUT', body: JSON.stringify(values) }),
  supplierErasure: (id: number) => request<ContactErasure>(`/api/suppliers/${id}/erasure`),
  eraseSupplierContact: (id: number) => request<ContactErasure>(`/api/suppliers/${id}/erase-contact`, { method: 'POST' }),
  saveSupplier: (id: number | null, values: { name: string; email: string }) =>
    request<Supplier>(id === null ? '/api/suppliers' : `/api/suppliers/${id}`, { method: id === null ? 'POST' : 'PUT', body: JSON.stringify(values) }),

  stock: (params: URLSearchParams, signal?: AbortSignal) =>
    request<Paged<{ rows: StockRow[] }>>(`/api/stock?${params}`, { signal }),

  products: () => request<{ products: Product[] }>('/api/products'),
  productDetail: (id: number) =>
    request<{ product: Product; stock: { warehouse_id: number; code: string; name: string; level: number }[] }>(
      `/api/products/${id}`,
    ),
  productMovements: (id: number, page: PageRequest, signal?: AbortSignal) =>
    request<Paged<{ movements: MovementRow[] }>>(`/api/products/${id}/movements?${pageQuery(page)}`, { signal }),
  createProduct: (values: Record<string, unknown>) => request<Product>('/api/products', post(values)),
  updateProduct: (id: number, values: Record<string, unknown>) =>
    request<Product>(`/api/products/${id}`, { method: 'PUT', body: JSON.stringify(values) }),
  /** The product a scanned code (GTIN or SKU) belongs to — 404 when none. */
  lookupProduct: (code: string) => request<{ product: Product }>(`/api/products/lookup?code=${encodeURIComponent(code)}`),
  deleteProduct: (id: number) => request<{ ok: true }>(`/api/products/${id}`, { method: 'DELETE' }),

  createMovement: (values: Record<string, unknown>) =>
    request<MovementRow>('/api/movements', post(values)),
  createTransfer: (values: Record<string, unknown>) =>
    request<{ ok: true; reference: string }>('/api/transfers', post(values)),

  purchaseOrders: (page: PageRequest, signal?: AbortSignal) =>
    request<Paged<{ purchase_orders: PoListRow[] }>>(`/api/purchase-orders?${pageQuery(page)}`, { signal }),
  purchaseOrderDetail: (id: number) => request<PurchaseOrderDetail>(`/api/purchase-orders/${id}`),
  createPurchaseOrder: (values: Record<string, unknown>) =>
    request<PurchaseOrderDetail>('/api/purchase-orders', post(values)),
  markOrdered: (id: number) =>
    request<PurchaseOrderDetail>(`/api/purchase-orders/${id}/order`, { method: 'POST' }),
  receivePurchaseOrder: (id: number, values: Record<string, unknown>) =>
    request<PurchaseOrderDetail>(`/api/purchase-orders/${id}/receive`, post(values)),
  closePurchaseOrder: (id: number, reason: string) =>
    request<PurchaseOrderDetail>(`/api/purchase-orders/${id}/close`, post({ reason })),
  deletePurchaseOrder: (id: number) =>
    request<{ ok: true }>(`/api/purchase-orders/${id}`, { method: 'DELETE' }),
};

/** URL for the stock CSV download (respects search / low filter). */
export function stockExportUrl(params?: URLSearchParams): string {
  const query = params && params.size > 0 ? `?${params}` : '';
  return `/api/stock/export.csv${query}`;
}
