import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { CATALOGUE } from '../../shared/catalogue';
import type { PeerStatus } from '../../shared/types';
import { offlineUrl } from '../frame';
import { ModuleFrame } from './ModuleFrame';
import { t } from '../i18n';

interface Props {
  module: PeerStatus | undefined;
  offline?: boolean;
  /** The module's own address of what to show; its front door by default. */
  path?: string;
  /** A new object asks again, also for the same path: whoever taps a notification twice may have gone elsewhere in the frame since. */
  view?: object;
}

/**
 * One pane: a whole module, running in its own process, drawn into a frame and
 * already signed in.
 *
 * THE TICKET IS SINGLE-USE, AND THAT SHAPES THIS ENTIRE COMPONENT. The URL from
 * `/api/embed/:moduleId` redeems exactly once, within thirty seconds, and the
 * module then sets its own cookie and redirects. So the src is fetched ONCE and
 * held in state; it must never be recomputed during a render, or a re-render
 * for any unrelated reason — a drag, a board rename — would point the frame at
 * a spent ticket and the module would answer 401 into a rectangle the person is
 * looking at.
 *
 * That is also why reloading is an explicit button rather than something the
 * browser could do on its own: after the redirect the frame is cross-origin, so
 * this window cannot reach into it, and a fresh view needs a fresh ticket.
 */
export function PaneFrame({ module: peer, offline = false, path = '/', view }: Props) {
  const [src, setSrc] = useState('');
  const [problem, setProblem] = useState('');
  /** Bumped by RELOAD to ask for a new ticket; never by an ordinary render. */
  const [attempt, setAttempt] = useState(0);
  const live = useRef(true);

  const id = peer?.id;
  const open = useCallback(async () => {
    // Without a connection no ticket can come; an installable module opens
    // from the browser's copy instead (src/frame.ts), the rest say so below.
    if (!id || offline) return;
    try {
      const { url } = await api.embed(id, path);
      if (live.current) {
        setSrc(url);
        setProblem('');
      }
    } catch (err) {
      if (live.current) setProblem(err instanceof ApiError ? err.message : t('Could not open this module'));
    }
  }, [id, offline, path]);

  useEffect(() => {
    live.current = true;
    void open();
    return () => {
      live.current = false;
    };
  }, [open, attempt, view]);

  if (!peer) {
    return <p className="pane__state mono">{t('THIS MODULE IS NOT IN THIS STACK')}</p>;
  }
  if (!peer.configured) {
    return <p className="pane__state mono">{t('{label} IS NOT WIRED — SET {name}', { label: peer.label.toUpperCase(), name: CATALOGUE.find((e) => e.id === peer.id)?.urlEnv })}</p>;
  }
  if (!peer.embeddable) {
    return (
      <p className="pane__state mono">
        {t('{label} CANNOT BE FRAMED — NO PUBLIC URL, OR IT AUTHENTICATES ITS OWN END USERS', { label: peer.label.toUpperCase() })}
      </p>
    );
  }
  if (offline) {
    const url = offlineUrl(peer);
    if (!url) return <p className="pane__state mono">{t('OFFLINE — {label} NEEDS THE CONNECTION', { label: peer.label.toUpperCase() })}</p>;
    return <ModuleFrame className="pane__frame" url={url} title={peer.label} />;
  }
  if (problem) {
    return (
      <div className="pane__state mono">
        <p>{problem}</p>
        <button className="pane__retry mono" onClick={() => setAttempt((n) => n + 1)}>
          {t('TRY AGAIN')}
        </button>
      </div>
    );
  }
  if (!src) return <p className="pane__state mono">{t('OPENING {label}…', { label: peer.label.toUpperCase() })}</p>;

  return <ModuleFrame className="pane__frame" url={src} title={peer.label} />;
}
