import { useEffect, useState } from 'react';
import type { AppConfig, ContactRow, DealDetail } from '../../shared/types';
import { api, ApiError, type CompanyOption } from '../api';
import { centsToInput, parseEurToCents } from '../format';
import { DecimalInput } from './DecimalInput';
import { Field, Modal, activeStages } from './ui';
import { said, t } from '../i18n';

export function DealEditor({
  config,
  deal,
  onClose,
  onSaved,
  onAuthLost,
}: {
  config: AppConfig;
  deal?: DealDetail;
  onClose: () => void;
  onSaved: (id: number) => void;
  onAuthLost: () => void;
}) {
  const editing = deal !== undefined;
  const [title, setTitle] = useState(deal?.title ?? '');
  const [companyId, setCompanyId] = useState<string>(deal ? String(deal.company_id) : '');
  const [contactId, setContactId] = useState<string>(
    deal?.primary_contact_id ? String(deal.primary_contact_id) : '',
  );
  const [value, setValue] = useState(deal ? centsToInput(deal.value_cents) : '');
  const [stage, setStage] = useState(deal?.stage ?? activeStages(config.stages)[0]!.key);
  const [note, setNote] = useState(deal?.note ?? '');
  const [companies, setCompanies] = useState<CompanyOption[]>([]);
  const [contacts, setContacts] = useState<ContactRow[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        setCompanies((await api.companyOptions()).companies);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) onAuthLost();
      }
    })();
  }, [onAuthLost]);

  useEffect(() => {
    if (!companyId) {
      setContacts([]);
      return;
    }
    // Another company chosen meanwhile: its contacts, not the slower answer's.
    let current = true;
    void (async () => {
      try {
        // The company's own contacts, whole — not one page of everyone's.
        const { contacts: found } = await api.company(Number(companyId));
        if (current) setContacts(found);
      } catch {
        if (current) setContacts([]);
      }
    })();
    return () => {
      current = false;
    };
  }, [companyId]);

  async function save() {
    const cents = value.trim() === '' ? 0 : parseEurToCents(value);
    if (cents === null) {
      setError(t('Value must be an amount like 12.000 or 12.000,00'));
      return;
    }
    setBusy(true);
    setError('');
    const payload: Record<string, unknown> = {
      title,
      company_id: Number(companyId),
      primary_contact_id: contactId ? Number(contactId) : null,
      value_cents: cents,
      note,
    };
    if (!editing) payload.stage = stage;
    try {
      const saved = editing ? await api.updateDeal(deal!.id, payload) : await api.createDeal(payload);
      onSaved(saved.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Save failed'));
      setBusy(false);
    }
  }

  return (
    <Modal
      eyebrow={editing ? t('EDIT DEAL') : t('NEW DEAL')}
      title={editing ? deal!.title : t('Create a deal')}
      error={error}
      onClose={onClose}
      actions={
        <>
          <button className="btn btn--ghost" onClick={onClose} disabled={busy}>
            {t('CANCEL')}
          </button>
          <button className="btn btn--primary" onClick={() => void save()} disabled={busy}>
            {busy ? t('SAVING…') : t('SAVE')}
          </button>
        </>
      }
    >
      <div className="modal__fields">
        <Field label={t('TITLE')} required>
          <input className="field__input" value={title} onChange={(e) => setTitle(e.target.value)} autoFocus />
        </Field>
        <Field label={t('VALUE (EUR)')}>
          <DecimalInput money value={value} onText={setValue} placeholder="0,00" />
        </Field>
        <Field label={t('COMPANY')} required>
          <select className="field__input" value={companyId} onChange={(e) => { setCompanyId(e.target.value); setContactId(''); }}>
            <option value="">{t('— select —')}</option>
            {companies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('PRIMARY CONTACT')}>
          <select className="field__input" value={contactId} onChange={(e) => setContactId(e.target.value)} disabled={!companyId}>
            <option value="">{t('— none —')}</option>
            {contacts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        {!editing && (
          <Field label={t('STARTING STAGE')}>
            <select className="field__input" value={stage} onChange={(e) => setStage(e.target.value)}>
              {activeStages(config.stages).map((s) => (
                <option key={s.key} value={s.key}>
                  {said(s.label)}
                </option>
              ))}
            </select>
          </Field>
        )}
      </div>
      <Field label={t('NOTE')}>
        <textarea className="field__input" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
    </Modal>
  );
}
