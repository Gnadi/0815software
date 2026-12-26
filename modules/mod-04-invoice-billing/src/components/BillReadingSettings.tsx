import { useEffect, useState } from 'react';
import type { BillReadingSettings as Settings } from '../../shared/types';
import { api, type BillReadingState } from '../api';
import { useCan } from '../access';
import { fmtDateTime } from '../when';
import { t } from '../i18n';

/**
 * Which model may read supplier invoices (server/bill-reading.ts). E-invoices
 * and printed PDFs are read by PS-15 without one; a model, asked through
 * PS-04, is what reads
 * scans and photos — and it means the invoice leaves the building, so it is
 * the administrator's choice, off by default. A class of PS-04's models
 * starts with those on the company's own server, where it does not leave.
 */

const MODELS: { value: Settings['model']; label: string }[] = [
  { value: null, label: t('None — e-invoices and printed PDFs only, no model is asked') },
  { value: 'tier:small', label: t('Class small — models on our own server first (text only)') },
  { value: 'tier:medium', label: t('Class medium — models on our own server first (text only)') },
  { value: 'anthropic', label: t('Anthropic (reads scans and photos)') },
  { value: 'openai', label: t('OpenAI (text only)') },
  { value: 'gemini', label: t('Google Gemini (text only)') },
  { value: 'ollama', label: t('Ollama, self-hosted (text only)') },
  { value: 'kimi', label: t('Kimi (text only)') },
];

export function BillReadingSettings({ onError }: { onError: (err: unknown) => void }) {
  const [state, setState] = useState<BillReadingState | null>(null);
  const [busy, setBusy] = useState(false);
  const canManage = useCan('manage');

  useEffect(() => {
    api.billReading().then(setState, onError);
  }, [onError]);

  if (!state) return null;

  async function choose(model: Settings['model']) {
    setBusy(true);
    try {
      setState(await api.saveBillReading(model));
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="section-title mono">{t('BILLS · READING THEM FROM THE DOCUMENT')}</div>
      <p className="resource__desc mono">
        {state.available
          ? t('PS-15 reads e-invoices (XRechnung, ZUGFeRD, ebInterface) exactly and printed PDFs from their labels. A model, through PS-04, reads what has no text layer — the invoice is then sent to that provider.')
          : t('Not connected: set READING_URL to PS-15 Document Reading to read bills from their documents. Bills are typed until then.')}
        {state.updated_at && ` ${t('Last changed by {person}, {time}.', { person: state.updated_by, time: fmtDateTime(state.updated_at) })}`}
      </p>
      <div className="editor__meta">
        <label className="field" style={{ gridColumn: '1 / -1' }}>
          <span className="field__label mono">{t('MODEL FOR DOCUMENTS WITHOUT STRUCTURED DATA')}</span>
          <select
            className="field__input"
            value={state.model ?? ''}
            disabled={!canManage || busy || !state.available}
            onChange={(e) => void choose((e.target.value || null) as Settings['model'])}
          >
            {MODELS.map((m) => (
              <option key={m.value ?? ''} value={m.value ?? ''}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
      </div>
    </>
  );
}
