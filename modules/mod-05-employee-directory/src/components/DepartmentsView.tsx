import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { DepartmentRow } from '../../shared/types';
import { api, ApiError } from '../api';
import { Can } from '../access';
import { Modal } from './Modal';
import { t } from '../i18n';

interface Props {
  onAuthLost: () => void;
}

interface ModalState {
  /** null = create. */
  editing: DepartmentRow | null;
}

export function DepartmentsView({ onAuthLost }: Props) {
  const [rows, setRows] = useState<DepartmentRow[] | null>(null);
  const [error, setError] = useState('');
  const [modal, setModal] = useState<ModalState | null>(null);

  const load = useCallback(async () => {
    try {
      const { departments } = await api.departments();
      setRows(departments);
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load departments'));
    }
  }, [onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  async function remove(dept: DepartmentRow) {
    if (!window.confirm(t('Delete department {code} · {name}?', { code: dept.code, name: dept.name }))) return;
    try {
      await api.deleteDepartment(dept.id);
      await load();
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Delete failed'));
    }
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ DIR.02 · STRUCTURE')}</div>
          <h1 className="resource__title">{t('Departments')}</h1>
          <p className="resource__desc">{t('The department tree — deletable only while empty.')}</p>
        </div>
        <div className="resource__actions">
          <Can>
            <button className="btn btn--primary" onClick={() => setModal({ editing: null })}>
              {t('+ ADD DEPARTMENT')}
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('CODE')}</th>
              <th className="mono">{t('NAME')}</th>
              <th className="mono">{t('PARENT')}</th>
              <th className="mono">{t('EMPLOYEES')}</th>
              <th className="mono">{t('CHILDREN')}</th>
              <th className="mono"></th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((dept) => (
              <tr key={dept.id}>
                <td>
                  <span className="badge badge--dept mono">{dept.code}</span>
                </td>
                <td>{dept.name}</td>
                <td>{dept.parent_name ?? '—'}</td>
                <td className="mono table__id">{dept.employee_count}</td>
                <td className="mono table__id">{dept.child_count}</td>
                <td>
                  <div className="table__rowactions">
                    <Can>
                      <button className="rowbtn mono" onClick={() => setModal({ editing: dept })}>
                        {t('EDIT')}
                      </button>
                    </Can>
                    <Can>
                      <button
                        className="rowbtn rowbtn--danger mono"
                        disabled={dept.employee_count > 0 || dept.child_count > 0}
                        onClick={() => void remove(dept)}
                      >
                        {t('DELETE')}
                      </button>
                    </Can>
                  </div>
                </td>
              </tr>
            ))}
            {rows && rows.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={6}>
                  {t('NO DEPARTMENTS YET')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {modal && (
        <DepartmentModal
          initial={modal.editing}
          all={rows ?? []}
          onClose={() => setModal(null)}
          onSaved={() => {
            setModal(null);
            void load();
          }}
          onAuthLost={onAuthLost}
        />
      )}
    </div>
  );
}

function DepartmentModal({
  initial,
  all,
  onClose,
  onSaved,
  onAuthLost,
}: {
  initial: DepartmentRow | null;
  all: DepartmentRow[];
  onClose: () => void;
  onSaved: () => void;
  onAuthLost: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [code, setCode] = useState(initial?.code ?? '');
  const [parentId, setParentId] = useState(initial?.parent_id ? String(initial.parent_id) : '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    const payload = { name, code, parent_id: parentId ? Number(parentId) : null };
    try {
      if (initial) await api.updateDepartment(initial.id, payload);
      else await api.createDepartment(payload);
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else if (err instanceof ApiError && err.details.length > 0) {
        setError(err.details.map((d) => `${d.field}: ${d.message}`).join(' · '));
      } else setError(err instanceof Error ? err.message : t('Save failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal onClose={onClose}>
      <form className="modal__card" onSubmit={(e) => void submit(e)}>
        <div className="modal__eyebrow mono">{initial ? t('DEPARTMENT #{id}', { id: initial.id }) : t('NEW DEPARTMENT')}</div>
        <h2 className="modal__title">{initial ? t('Edit department') : t('Add department')}</h2>
        {error && <div className="modal__error mono" role="alert">{error}</div>}
        <div className="modal__fields">
          <label className="field">
            <span className="field__label mono">
              {t('NAME')} <span className="field__req">*</span>
            </span>
            <input className="field__input" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
          </label>
          <label className="field">
            <span className="field__label mono">
              {t('CODE')} <span className="field__req">*</span>
            </span>
            <input className="field__input mono" value={code} onChange={(e) => setCode(e.target.value)} />
          </label>
          <label className="field">
            <span className="field__label mono">{t('PARENT DEPARTMENT')}</span>
            <select className="field__input" value={parentId} onChange={(e) => setParentId(e.target.value)}>
              <option value="">{t('— none (top level) —')}</option>
              {all
                .filter((d) => d.id !== initial?.id)
                .map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.code} · {d.name}
                  </option>
                ))}
            </select>
          </label>
        </div>
        <div className="modal__actions">
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            {t('CANCEL')}
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy}>
            {busy ? t('SAVING…') : t('SAVE')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
