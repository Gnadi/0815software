import { useState } from 'react';
import { AccessProvider, type AccessLevel } from './access';
import type { AppConfig } from '../shared/types';
import { api } from './api';
import { ExportView } from './components/ExportView';
import { LanguagePicker } from './components/LanguagePicker';
import { t, verbatim } from './i18n';
import { Login } from './components/Login';
import { MatchingSettingsView } from './components/MatchingSettings';
import { PoDetailView } from './components/PoDetail';
import { PoEditor } from './components/PoEditor';
import { PosView } from './components/PosView';
import { RfqDetailView } from './components/RfqDetail';
import { RfqEditor } from './components/RfqEditor';
import { RfqsView } from './components/RfqsView';
import { SuppliersView } from './components/SuppliersView';
import { AiApps } from './components/AiApps';
import { ChangeLog } from './components/ChangeLog';
import { NotRunning, SignInAgain, useSession } from './session';
import { Draft } from './unsaved';
import { useView, type Screens } from './view';

export type View =
  | { name: 'rfqs' }
  | { name: 'rfq'; id: number }
  | { name: 'rfq-editor'; id: number | null }
  | { name: 'pos'; status?: string }
  | { name: 'po'; id: number }
  | { name: 'po-editor'; id: number | null }
  | { name: 'suppliers' }
  | { name: 'export' }
  | { name: 'matching' }
  | { name: 'ai' }
  | { name: 'changes' };

const NAV: { view: View; label: string; manage?: true }[] = [
  { view: { name: 'rfqs' }, label: t('RFQs') },
  { view: { name: 'pos' }, label: t('Purchase Orders') },
  { view: { name: 'suppliers' }, label: t('Suppliers') },
  { view: { name: 'export' }, label: t('ERP Export') },
  { view: { name: 'matching' }, label: t('Matching') },
  { view: { name: 'ai' }, label: t('AI apps') },
  { view: { name: 'changes' }, label: t('Change log'), manage: true },
];

/** Every screen, and what its address carries (src/view.ts). */
const SCREENS: Screens<View> = {
  rfqs: [],
  rfq: ['id'],
  'rfq-editor': ['id'],
  pos: ['status?'],
  po: ['id'],
  'po-editor': ['id'],
  suppliers: [],
  export: [],
  matching: [],
  ai: [],
  changes: [],
};

/** Where a line of the change log leads: the collection in its route, and the screen of one record. */
const RECORDS: Record<string, (id: string) => View> = {
  rfqs: (id) => ({ name: 'rfq', id: Number(id) }),
  pos: (id) => ({ name: 'po', id: Number(id) }),
};

export function App() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [access, setAccess] = useState<AccessLevel>('view');
  const { view, setView, go, restart } = useView<View>(SCREENS, { name: 'rfqs' }, { passing: ['rfq-editor', 'po-editor'] });

  const session = useSession(async () => {
    // /api/config doubles as the session probe — and is the ONE
    // source of approval rules and export profiles for the whole UI.
    setConfig(await api.config());
    const me = await api.me();
    setAccess(me.access);
    return me.username;
  }, restart);
  const { onAuthLost } = session;

  if (!session.running || !config) {
    return (
      <NotRunning session={session}>
        <Login onSuccess={session.start} />
      </NotRunning>
    );
  }

  const activeNav =
    view.name === 'rfq' || view.name === 'rfq-editor'
      ? 'rfqs'
      : view.name === 'po' || view.name === 'po-editor'
        ? 'pos'
        : view.name;

  return (
    <AccessProvider level={access}>
      <div className="shell">
        <SignInAgain session={session}>
          <Login onSuccess={session.start} />
        </SignInAgain>
        <aside className="sidebar">
          <div className="sidebar__brand mono">
            <span className="sidebar__num">{verbatim('MOD-06')}</span>
            <span>{t('PROCUREMENT TRACKER')}</span>
          </div>
          <nav className="sidebar__nav">
            {NAV.filter((n) => !n.manage || access === 'manage').map(({ view: target, label }) => (
              <button
                key={target.name}
                className={`sidebar__item mono ${target.name === activeNav ? 'is-active' : ''}`}
                onClick={() => go(target)}
              >
                {label}
              </button>
            ))}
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
          {view.name === 'ai' && <AiApps onAuthLost={onAuthLost} />}
          {view.name === 'changes' && <ChangeLog records={RECORDS} onOpen={setView} onAuthLost={onAuthLost} />}
          {view.name === 'rfqs' && (
            <RfqsView
              onOpen={(id) => setView({ name: 'rfq', id })}
              onNew={() => setView({ name: 'rfq-editor', id: null })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'rfq' && (
            <RfqDetailView
              id={view.id}
              onBack={() => setView({ name: 'rfqs' })}
              onEdit={(id) => setView({ name: 'rfq-editor', id })}
              onOpenPo={(id) => setView({ name: 'po', id })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'rfq-editor' && (
            <Draft>
              <RfqEditor
                id={view.id}
                onDone={(id) => setView(id === null ? { name: 'rfqs' } : { name: 'rfq', id })}
                onAuthLost={onAuthLost}
              />
            </Draft>
          )}
          {view.name === 'pos' && (
            <PosView
              initialStatus={view.status}
              onOpen={(id) => setView({ name: 'po', id })}
              onNew={() => setView({ name: 'po-editor', id: null })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'po' && (
            <PoDetailView
              id={view.id}
              config={config}
              onBack={() => setView({ name: 'pos' })}
              onEdit={(id) => setView({ name: 'po-editor', id })}
              onOpenRfq={(id) => setView({ name: 'rfq', id })}
              onAuthLost={onAuthLost}
            />
          )}
          {view.name === 'po-editor' && (
            <Draft>
              <PoEditor
                id={view.id}
                config={config}
                onDone={(id) => setView(id === null ? { name: 'pos' } : { name: 'po', id })}
                onAuthLost={onAuthLost}
              />
            </Draft>
          )}
          {view.name === 'suppliers' && <SuppliersView onAuthLost={onAuthLost} />}
          {view.name === 'export' && <ExportView config={config} onAuthLost={onAuthLost} />}
          {view.name === 'matching' && <MatchingSettingsView onAuthLost={onAuthLost} />}
        </main>
      </div>
    </AccessProvider>
  );
}
