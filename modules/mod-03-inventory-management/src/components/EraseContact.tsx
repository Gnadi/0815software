import { useEffect, useState } from 'react';
import type { ContactErasure } from '../../shared/types';
import { api, ApiError } from '../api';
import { said, t } from '../i18n';
import { fmtDate } from '../when';
import { Modal } from './Modal';

const FIELD = { contact: t('the contact person'), email: t('the email address'), notes: t('the notes') } as const;

/**
 * ERASE A SUPPLIER'S CONTACT (GDPR Art. 17) — says what would go and what the
 * law keeps, then does it, then says what is left to do elsewhere. The same
 * file in MOD-03 and MOD-06 (deploy/test/vat.test.ts).
 */
export function EraseContact({ supplier, onClose, onErased, onAuthLost }: { supplier: { id: number; name: string }; onClose: () => void; onErased: () => void; onAuthLost: () => void }) {
  const [report, setReport] = useState<ContactErasure | null>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const fail = (err: unknown) => {
    if (err instanceof ApiError && err.status === 401) onAuthLost();
    else setError(err instanceof Error ? err.message : t('Request failed'));
  };
  useEffect(() => {
    api.supplierErasure(supplier.id).then(setReport, fail);
  }, [supplier.id]);

  async function erase() {
    setBusy(true);
    setError('');
    try {
      setReport(await api.eraseSupplierContact(supplier.id));
      setDone(true);
      onErased();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }

  const goes = report ? [...report.fields.map((f) => FIELD[f]), ...(report.erased.length > 0 ? [t('the free text on {documents}', { documents: report.erased.map(said).join(', ') })] : [])] : [];
  return (
    <Modal onClose={onClose}>
      <div className="modal__card">
        <div className="modal__eyebrow mono">{t('ERASE CONTACT')}</div>
        <h2 className="modal__title">{supplier.name}</h2>
        {error && <div className="modal__error mono" role="alert">{error}</div>}
        {!report && !error && <p className="mono">{t('LOADING…')}</p>}
        {report && (
          <div role="status">
            {goes.length === 0 && <p className="resource__desc">{t('No contact is stored here.')}</p>}
            {goes.length > 0 && <p className="resource__desc">{done ? t('Erased') : t('Goes for good')}: {goes.join(', ')}.</p>}
            {!done && <p className="resource__desc">{t('The supplier itself, its orders and their numbers stay.')}</p>}
            {report.kept.length > 0 && (
              <>
                <p className="resource__desc">{t('Free text on these documents has to stay. If it names the person, erase again after that day:')}</p>
                <ul className="resource__desc">
                  {report.kept.map((k) => (
                    <li key={k.ref}>
                      {said(k.ref)} — {k.until ? t('until {until}', { until: fmtDate(k.until) }) : t('not closed yet')}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {(done || goes.length === 0) && (
              <>
                <p className="resource__desc">{t('Not reached from here:')}</p>
                <ul className="resource__desc">
                  {report.not_reached.map((place) => (
                    <li key={place}>{said(place)}</li>
                  ))}
                  <li>{t('Backups made before now. Add a line to erasures.txt in the stack folder, so that a restore does not bring the person back.')}</li>
                </ul>
              </>
            )}
          </div>
        )}
        <div className="modal__actions">
          <button className="btn btn--ghost" type="button" onClick={onClose}>
            {done ? t('CLOSE') : t('CANCEL')}
          </button>
          {!done && goes.length > 0 && (
            <button className="btn btn--primary" type="button" disabled={busy} onClick={() => void erase()}>
              {busy ? t('ERASING…') : t('ERASE FOR GOOD')}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
