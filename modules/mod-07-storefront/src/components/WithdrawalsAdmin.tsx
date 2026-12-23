import { useCallback, useState } from 'react';
import type { Withdrawal } from '../../shared/types';
import { admin, ApiError } from '../api';
import { fmtDateTime } from '../format';
import { Pager, usePagedList, type PageRequest } from '../paging';

export function WithdrawalsAdmin({ onOpenOrder, onAuthLost }: { onOpenOrder: (id: number) => void; onAuthLost: () => void }) {
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  const onError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof ApiError ? err.message : 'Could not load the withdrawals');
    },
    [onAuthLost],
  );
  const fetchPage = useCallback(async (page: PageRequest, signal: AbortSignal) => {
    const res = await admin.withdrawals(page, signal);
    setError('');
    return { items: res.withdrawals, total: res.total };
  }, []);
  const page = usePagedList<Withdrawal>(fetchPage, String(version), onError);

  async function handled(id: number) {
    try {
      await admin.withdrawalHandled(id);
      setVersion((v) => v + 1);
    } catch (err) {
      onError(err);
    }
  }

  return (
    <section>
      <div className="resource__head">
        <div>
          <p className="resource__eyebrow mono">WITHDRAWALS</p>
          <h1 className="resource__title">Withdrawals</h1>
          <p className="resource__desc">
            As customers declared them. Check the period, cancel or refund the order, then mark it handled — the money is due
            back within 14 days.
          </p>
        </div>
      </div>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">RECEIVED (UTC)</th>
              <th className="mono">ORDER</th>
              <th className="mono">CUSTOMER</th>
              <th className="mono">WITHDRAWN</th>
              <th className="mono">HANDLED</th>
            </tr>
          </thead>
          <tbody>
            {(page.items ?? []).map((w) => (
              <tr key={w.id}>
                <td className="table__id mono">{fmtDateTime(w.received_at)}</td>
                <td className="mono">
                  {w.order_id !== null ? (
                    <button className="linklike" onClick={() => onOpenOrder(w.order_id!)}>{w.matched_ref}</button>
                  ) : (
                    <>{w.order_ref} <span className="field__error" role="alert">NO SUCH ORDER FOR THIS EMAIL</span></>
                  )}
                </td>
                <td>{w.name}<div className="table__id mono">{w.email}</div></td>
                <td>{w.scope || 'The whole order'}</td>
                <td className="table__id mono">
                  {w.handled_at ? `${fmtDateTime(w.handled_at)} · ${w.handled_by}` : (
                    <button className="rowbtn mono" onClick={() => void handled(w.id)}>MARK HANDLED</button>
                  )}
                </td>
              </tr>
            ))}
            {page.items?.length === 0 && (
              <tr><td className="table__empty mono" colSpan={5}>NONE SO FAR</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <Pager offset={page.offset} total={page.total} onChange={page.setOffset} />
    </section>
  );
}
