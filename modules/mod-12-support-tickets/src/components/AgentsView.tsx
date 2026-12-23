import { useState, type FormEvent } from 'react';
import type { Agent } from '../../shared/types';
import { Can } from '../access';
import { api, ApiError } from '../api';

interface Props {
  agents: Agent[];
  onChanged: () => void;
  onAuthLost: () => void;
}

export function AgentsView({ agents, onChanged, onAuthLost }: Props) {
  const [form, setForm] = useState<{ id: number | null; name: string; email: string } | null>(null);
  const [error, setError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!form) return;
    setError('');
    try {
      await api.saveAgent(form.id, { name: form.name, email: form.email });
      setForm(null);
      onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setError(err instanceof ApiError && err.details.length > 0 ? err.details.map((d) => d.message).join(' · ') : err instanceof Error ? err.message : 'Save failed');
    }
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">§ SUP.03 · TEAM</div>
          <h1 className="resource__title">Agents</h1>
          <p className="resource__desc">
            The support team tickets can be assigned to. This is no sign-in: people sign in through PS-01, and the email here
            is what ties them to their tickets. An agent is not deleted — past tickets name them.
          </p>
        </div>
        <Can level="manage">
          <button className="btn btn--primary" onClick={() => setForm({ id: null, name: '', email: '' })}>
            + ADD AGENT
          </button>
        </Can>
      </div>

      {form && (
        <form className="editbar" onSubmit={(e) => void submit(e)}>
          <label className="field">
            <span className="field__label mono">NAME</span>
            <input className="field__input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} autoFocus />
          </label>
          <label className="field">
            <span className="field__label mono">EMAIL</span>
            <input className="field__input" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          </label>
          <button className="btn btn--ghost" type="button" onClick={() => setForm(null)}>
            CANCEL
          </button>
          <button className="btn btn--primary" type="submit">
            SAVE →
          </button>
        </form>
      )}
      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="table-wrap">
        <table className="table" style={{ minWidth: 520 }}>
          <thead>
            <tr>
              <th className="mono">NAME</th>
              <th className="mono">EMAIL</th>
              <th className="mono" aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {agents.map((a) => (
              <tr key={a.id}>
                <td>{a.name}</td>
                <td className="mono table__id">{a.email}</td>
                <td>
                  <Can level="manage">
                    <button className="btn btn--ghost" onClick={() => setForm({ id: a.id, name: a.name, email: a.email })}>
                      EDIT
                    </button>
                  </Can>
                </td>
              </tr>
            ))}
            {agents.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={3}>
                  NO AGENTS YET — ADD THE TEAM TO ASSIGN TICKETS
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
