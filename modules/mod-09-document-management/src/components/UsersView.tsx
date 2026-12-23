import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { GlobalRole, UserRef } from '../../shared/types';
import { api, ApiError } from '../api';

interface Props {
  /** The signed-in administrator's own id. */
  me: number;
  onAuthLost: () => void;
}

export function UsersView({ me, onAuthLost }: Props) {
  const [users, setUsers] = useState<UserRef[]>([]);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const [passwordFor, setPasswordFor] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const { users: list } = await api.users();
      setUsers(list);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : 'Failed to load');
    }
  }, [onAuthLost]);

  const change = async (action: () => Promise<unknown>) => {
    setError('');
    try {
      await action();
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : 'Failed');
    }
  };

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <div className="page__head page__head--split">
        <div>
          <div className="page__eyebrow mono">MOD-09 · ADMIN</div>
          <h1 className="page__title">Users</h1>
          <p className="page__desc">Global roles. Admins see every matter; members see only granted matters. Someone who left is disabled, not deleted: their name stays on what they did.</p>
        </div>
        <button className="btn btn--primary" onClick={() => setCreating((v) => !v)}>
          {creating ? 'CLOSE' : 'NEW USER +'}
        </button>
      </div>

      {error && <div className="page__error mono" role="alert">{error}</div>}
      {creating && (
        <NewUserForm
          onDone={() => {
            setCreating(false);
            void load();
          }}
        />
      )}

      <div className="table-wrap">
        <table className="table table--tight">
          <thead>
            <tr>
              <th>Name</th>
              <th>Username</th>
              <th>Global role</th>
              <th>Access</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id}>
                <td>{u.name}</td>
                <td className="mono">{u.username}</td>
                <td>
                  <select
                    className="field__input"
                    aria-label={`Global role of ${u.name}`}
                    value={u.role}
                    disabled={u.disabled_at !== null}
                    onChange={(e) => void change(() => api.updateUser(u.id, { role: e.target.value }))}
                  >
                    <option value="member">member</option>
                    <option value="admin">admin</option>
                  </select>
                </td>
                <td>
                  <span className={`badge ${u.disabled_at === null ? 'badge--delivered' : 'badge--cancelled'}`}>{u.disabled_at === null ? 'active' : 'disabled'}</span>
                </td>
                <td>
                  {passwordFor === u.id ? (
                    <PasswordForm
                      name={u.name}
                      onCancel={() => setPasswordFor(null)}
                      onSave={(password) =>
                        void change(async () => {
                          await api.setUserPassword(u.id, password);
                          setPasswordFor(null);
                        })
                      }
                    />
                  ) : (
                    <>
                      <button className="btn btn--ghost" onClick={() => setPasswordFor(u.id)}>
                        SET PASSWORD
                      </button>{' '}
                      {u.disabled_at !== null ? (
                        <button className="btn btn--ghost" onClick={() => void change(() => api.updateUser(u.id, { disabled: false }))}>
                          ENABLE
                        </button>
                      ) : (
                        u.id !== me && (
                          <button
                            className="btn btn--danger"
                            onClick={() => {
                              if (window.confirm(`Disable ${u.name}? They are signed out everywhere and cannot sign in again.`)) {
                                void change(() => api.updateUser(u.id, { disabled: true }));
                              }
                            }}
                          >
                            DISABLE
                          </button>
                        )
                      )}
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function PasswordForm({ name, onSave, onCancel }: { name: string; onSave: (password: string) => void; onCancel: () => void }) {
  const [password, setPassword] = useState('');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSave(password);
      }}
    >
      <label className="field">
        <span className="field__label mono">NEW PASSWORD (MIN 8)</span>
        <input className="field__input" type="password" autoComplete="new-password" minLength={8} required value={password} onChange={(e) => setPassword(e.target.value)} aria-label={`New password for ${name}`} />
      </label>
      <button className="btn btn--primary" type="submit">
        SAVE
      </button>{' '}
      <button className="btn btn--ghost" type="button" onClick={onCancel}>
        CANCEL
      </button>
    </form>
  );
}

function NewUserForm({ onDone }: { onDone: () => void }) {
  const [username, setUsername] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState<GlobalRole>('member');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.createUser({ username: username.trim().toLowerCase(), name, role, password });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card card--form" onSubmit={(e) => void submit(e)}>
      <div className="formrow">
        <label className="field">
          <span className="field__label mono">USERNAME</span>
          <input className="field__input" value={username} onChange={(e) => setUsername(e.target.value)} />
        </label>
        <label className="field field--grow">
          <span className="field__label mono">NAME</span>
          <input className="field__input" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="field">
          <span className="field__label mono">ROLE</span>
          <select className="field__input" value={role} onChange={(e) => setRole(e.target.value as GlobalRole)}>
            <option value="member">member</option>
            <option value="admin">admin</option>
          </select>
        </label>
      </div>
      <label className="field">
        <span className="field__label mono">PASSWORD (MIN 8)</span>
        <input className="field__input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
      </label>
      {error && <div className="login__error mono" role="alert">{error}</div>}
      <button className="btn btn--primary" type="submit" disabled={busy}>
        {busy ? 'CREATING…' : 'CREATE USER'}
      </button>
    </form>
  );
}
