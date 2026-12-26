import { useState } from 'react';
import { AccessProvider, type AccessLevel } from './access';
import type { ResourceDef } from '../shared/resources';
import { api } from './api';
import { ChangeLog } from './components/ChangeLog';
import { LanguagePicker } from './components/LanguagePicker';
import { t, verbatim } from './i18n';
import { Login } from './components/Login';
import { ResourceView } from './components/ResourceView';
import { labelOf } from './resource-texts';
import { NotRunning, SignInAgain, useSession } from './session';
import { useView, type Screens } from './view';

/** One screen per resource; without `of`, the first one. */
type View = { name: 'resource'; of?: string } | { name: 'changes' };
const SCREENS: Screens<View> = { resource: ['of?'], changes: [] };

export function App() {
  const [resources, setResources] = useState<ResourceDef[] | null>(null);
  const [access, setAccess] = useState<AccessLevel>('view');
  const { view, go, restart } = useView<View>(SCREENS, { name: 'resource' });

  const session = useSession(async () => {
    const config = await api.config();
    setResources(config.resources);
    setAccess(config.access);
    return config.username;
  }, restart);

  if (!session.running || !resources) {
    return (
      <NotRunning session={session}>
        <Login onSuccess={session.start} />
      </NotRunning>
    );
  }

  const resource = view.name === 'resource' ? (resources.find((r) => r.name === view.of) ?? resources[0]) : undefined;

  return (
    <AccessProvider level={access}>
      <div className="shell">
        <SignInAgain session={session}>
          <Login onSuccess={session.start} />
        </SignInAgain>
        <aside className="sidebar">
          <div className="sidebar__brand mono">
            <span className="sidebar__num">{verbatim('MOD-02')}</span>
            <span>{t('ADMIN DASHBOARD')}</span>
          </div>
          <nav className="sidebar__nav">
            {resources.map((r) => (
              <button
                key={r.name}
                className={`sidebar__item mono ${r.name === resource?.name ? 'is-active' : ''}`}
                onClick={() => go({ name: 'resource', of: r.name })}
              >
                {labelOf(r)}
              </button>
            ))}
            {access === 'manage' && (
              <button className={`sidebar__item mono ${view.name === 'changes' ? 'is-active' : ''}`} onClick={() => go({ name: 'changes' })}>
                {t('Change log')}
              </button>
            )}
          </nav>
          <div className="sidebar__foot mono">
            <span>{verbatim('0815SOFTWARE · AGPL-3.0')}</span>
            <LanguagePicker />
            <button
              className="sidebar__logout mono"
              onClick={() => {
                void session.signOut(api.logout);
              }}
            >
              {t('LOG OUT ↗')}
            </button>
          </div>
        </aside>
        <main className="main">
          {resource && (
            <ResourceView key={resource.name} resource={resource} onAuthLost={session.onAuthLost} />
          )}
          {view.name === 'changes' && <ChangeLog onAuthLost={session.onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}
