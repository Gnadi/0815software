import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { PurchaseOrderDetail, Warehouse } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtDateTime, fmtQty } from '../format';
import { decimalText, parseDecimal } from '../numbers';
import { DecimalInput } from './DecimalInput';
import { StatusBadge } from './StatusBadge';
import { ScanBox } from './ScanBox';
import { Can, useCan } from '../access';

interface Props {
  id: number;
  warehouses: Warehouse[];
  onBack: () => void;
  onAuthLost: () => void;
}

export function PurchaseOrderView({ id, warehouses, onBack, onAuthLost }: Props) {
  const [po, setPo] = useState<PurchaseOrderDetail | null>(null);
  const [warehouse, setWarehouse] = useState(String(warehouses[0]?.id ?? ''));
  const [receiveQty, setReceiveQty] = useState<Record<number, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [closing, setClosing] = useState<string | null>(null);
  // Receiving is a write: someone who can only view sees the PO, not the form.
  const canEdit = useCan();

  const load = useCallback(async () => {
    try {
      setPo(await api.purchaseOrderDetail(id));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : 'Failed to load purchase order');
    }
  }, [id, onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await action();
      setReceiveQty({});
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthLost();
        return;
      }
      if (err instanceof ApiError) {
        setError(err.details.length > 0 ? err.details.map((d) => d.message).join(' · ') : err.message);
      } else {
        setError('Request failed');
      }
    } finally {
      setBusy(false);
    }
  }

  async function receive(event: FormEvent) {
    event.preventDefault();
    await run(() =>
      api.receivePurchaseOrder(id, {
        warehouse_id: Number(warehouse),
        lines: Object.entries(receiveQty)
          .map(([lineId, qty]) => ({ line_id: Number(lineId), quantity: qty.trim() === '' ? 0 : (parseDecimal(qty) ?? NaN) }))
          .filter((line) => line.quantity !== 0),
      }),
    );
  }

  if (!po) {
    return error ? (
      <div>
        <button className="backlink mono" onClick={onBack}>
          ← PURCHASE ORDERS
        </button>
        <div className="resource__error mono" role="alert">{error}</div>
      </div>
    ) : (
      <div className="boot mono">LOADING…</div>
    );
  }

  const receivable = canEdit && (po.status === 'ordered' || po.status === 'partially_received');

  return (
    <div>
      <button className="backlink mono" onClick={onBack}>
        ← PURCHASE ORDERS
      </button>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">§ INV.03 · PURCHASE ORDER</div>
          <h1 className="resource__title">
            <span className="mono">{po.po_number}</span> · {po.supplier_name}
          </h1>
          <p className="resource__desc">
            Created {fmtDateTime(po.created_at)} · <StatusBadge status={po.status} />
          </p>
        </div>
        {po.status === 'draft' && (
          <div className="resource__actions">
            <Can>
              <button
                className="btn btn--ghost"
                disabled={busy}
                onClick={() => {
                  if (window.confirm(`Delete draft ${po.po_number}?`)) {
                    void run(async () => {
                      await api.deletePurchaseOrder(id);
                      onBack();
                    });
                  }
                }}
              >
                DELETE DRAFT
              </button>
            </Can>
            <Can>
              <button className="btn btn--primary" disabled={busy} onClick={() => void run(() => api.markOrdered(id))}>
                MARK ORDERED →
              </button>
            </Can>
          </div>
        )}
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      {po.status === 'closed' && (
        <p className="receive-bar__hint mono">
          CLOSED {po.closed_at && fmtDateTime(po.closed_at)} BY {po.closed_by} — {po.close_reason}
        </p>
      )}

      {receivable && (
        <ScanBox
          label="SCAN TO COUNT IN"
          onAuthLost={onAuthLost}
          onFound={(product) => {
            // One scan, one unit: the line for that product counts up.
            const line = po.lines.find((l) => l.product_id === product.id);
            if (!line) {
              setError(`${product.sku} is not on this purchase order`);
              return;
            }
            setError('');
            const current = parseDecimal(receiveQty[line.id] ?? '') ?? 0;
            setReceiveQty({ ...receiveQty, [line.id]: decimalText(current + 1) });
          }}
        />
      )}

      <form onSubmit={(e) => void receive(e)}>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th className="mono">SKU</th>
                <th className="mono">PRODUCT</th>
                <th className="mono">ORDERED</th>
                <th className="mono">RECEIVED</th>
                <th className="mono">OPEN</th>
                {receivable && <th className="mono">RECEIVE NOW</th>}
              </tr>
            </thead>
            <tbody>
              {po.lines.map((line) => {
                const open = Math.round((line.qty_ordered - line.qty_received) * 1000) / 1000;
                return (
                  <tr key={line.id}>
                    <td className="mono">{line.sku}</td>
                    <td>{line.product_name}</td>
                    <td className="table__num mono">
                      {fmtQty(line.qty_ordered)} {line.unit}
                    </td>
                    <td className="table__num mono">{fmtQty(line.qty_received)}</td>
                    <td className="table__num mono">{open > 0 ? fmtQty(open) : '—'}</td>
                    {receivable && (
                      <td>
                        {open > 0 ? (
                          <DecimalInput aria-label={`Receive now: ${line.sku}`}
                            className="field__input receive-input mono"
                            placeholder="0"
                            value={receiveQty[line.id] ?? ''}
                            onText={(qty) => setReceiveQty({ ...receiveQty, [line.id]: qty })}
                          />
                        ) : (
                          <span className="mono table__id">COMPLETE</span>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {receivable && (
          <div className="receive-bar">
            <label className="field receive-bar__warehouse">
              <span className="field__label mono">RECEIVE INTO</span>
              <select className="field__input" value={warehouse} onChange={(e) => setWarehouse(e.target.value)}>
                {warehouses.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.code} — {w.name}
                  </option>
                ))}
              </select>
            </label>
            <button className="btn btn--primary" type="submit" disabled={busy}>
              {busy ? 'RECEIVING…' : 'RECEIVE GOODS →'}
            </button>
            <span className="receive-bar__hint mono">
              PARTIAL RECEIPTS ALLOWED · OVER-RECEIPT IS REJECTED
            </span>
            {closing === null && (
              <button className="btn btn--ghost" type="button" disabled={busy} onClick={() => setClosing('')}>
                CLOSE WITHOUT THE REST
              </button>
            )}
          </div>
        )}
        {po.status === 'draft' && (
          <p className="receive-bar__hint mono" style={{ marginTop: 14 }}>
            DRAFT — MARK AS ORDERED BEFORE RECEIVING GOODS
          </p>
        )}
      </form>

      {receivable && closing !== null && (
        <form
          className="receive-bar"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await api.closePurchaseOrder(id, closing);
              setClosing(null);
            });
          }}
        >
          <label className="field receive-bar__warehouse">
            <span className="field__label mono">WHY THE REST WILL NOT COME</span>
            <input className="field__input" value={closing} onChange={(e) => setClosing(e.target.value)} maxLength={500} required autoFocus />
          </label>
          <button className="btn btn--primary" type="submit" disabled={busy}>
            CLOSE ORDER →
          </button>
          <button className="btn btn--ghost" type="button" onClick={() => setClosing(null)}>
            CANCEL
          </button>
        </form>
      )}
    </div>
  );
}
