import { useEffect, useState, type FormEvent } from 'react';
import { admin, ApiError } from '../api';
import { LanguagePicker } from './LanguagePicker';
import { said, t, verbatim } from '../i18n';

export function Login({ onSuccess }: { onSuccess: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [defaultLogin, setDefaultLogin] = useState(false);

  useEffect(() => {
    // Only a hint: without an answer the form works the same.
    void admin.authMode().then((mode) => setDefaultLogin(mode.defaultCredentials)).catch(() => undefined);
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await admin.login(username, password);
      onSuccess();
    } catch (err) {
      setError(err instanceof ApiError ? said(err.message) : t('Login failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <form className="login__card" onSubmit={(e) => void submit(e)}>
        <div className="login__eyebrow mono">{verbatim('MOD-07')} · {t('STOREFRONT ADMIN')}</div>
        <h1 className="login__title">{t('Sign in')}</h1>
        <label className="field">
          <span className="field__label mono">{t('USERNAME')}</span>
          <input
            className="field__input"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            autoFocus
          />
        </label>
        <label className="field">
          <span className="field__label mono">{t('PASSWORD')}</span>
          <input
            className="field__input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
          />
        </label>
        {error && <div className="login__error mono" role="alert">{error}</div>}
        <button className="btn btn--primary" type="submit" disabled={busy}>
          {busy ? t('SIGNING IN…') : t('SIGN IN →')}
        </button>
        {defaultLogin && <div className="login__hint mono">{t('LOCAL DEV DEFAULT · admin / admin — SHOP IS AT /')}</div>}
        <LanguagePicker />
      </form>
    </div>
  );
}
