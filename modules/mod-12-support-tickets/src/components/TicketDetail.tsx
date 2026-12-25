import { useCallback, useEffect, useState } from 'react';
import type {
  Agent,
  AppConfig,
  CannedResponse,
  Priority,
  SlaLeg,
  Status,
  TicketDetail as TicketDetailData,
  TicketEvent,
} from '../../shared/types';
import { api, ApiError } from '../api';
import { channelLabel, channelWord, fmtDateTime, fmtMinutes, fmtRelative, orErased, priorityLabel, statusLabel, statusWord } from '../format';
import { PriorityBadge, SlaBadge, StatusBadge } from './Badges';
import { useCan } from '../access';
import { AttachmentList, FilePicker, toUploads } from './Files';
import { t, tn } from '../i18n';

interface Props {
  ticketRef: string;
  config: AppConfig;
  agents: Agent[];
  onBack: () => void;
  onAuthLost: () => void;
}

function EventRow({ ev, agentName, fileHref }: { ev: TicketEvent; agentName: string; fileHref: (id: number) => string }) {
  const actor =
    ev.actor_type === 'agent' ? t('{actor} · agent', { actor: ev.actor }) : ev.actor_type === 'system' ? t('system') : orErased(ev.actor);
  const { payload } = ev;
  const created = { channel: channelWord(payload.channel ?? 'web'), priority: priorityLabel(payload.to_priority ?? 'normal') };
  const moved = { to: payload.to && statusLabel(payload.to), from: payload.from && statusWord(payload.from) };
  return (
    <div className="event">
      <div className="event__meta">
        <span className="event__when mono">{fmtDateTime(ev.created_at)}</span>
        <span className="event__actor">{actor}</span>
      </div>
      <div className="event__body">
        {ev.type === 'created' && (
          <span className="event__line">
            {ev.attachments.length === 0
              ? t('Ticket created via {channel} at {priority} priority.', created)
              : tn(ev.attachments.length, 'Ticket created via {channel} at {priority} priority, with {n} file.', 'Ticket created via {channel} at {priority} priority, with {n} files.', created)}
          </span>
        )}
        {ev.type === 'status_change' && (
          <span className="event__line">
            {payload.reopened
              ? moved.from
                ? t('Reopened → {to} (from {from}).', moved)
                : t('Reopened → {to}.', moved)
              : moved.from
                ? t('Status → {to} (from {from}).', moved)
                : t('Status → {to}.', moved)}
          </span>
        )}
        {ev.type === 'priority_change' && (
          <span className="event__line">
            {t('Priority {from_priority} → {to_priority}.', { from_priority: payload.from_priority && priorityLabel(payload.from_priority), to_priority: payload.to_priority && priorityLabel(payload.to_priority) })}
          </span>
        )}
        {ev.type === 'assignment' && (
          <span className="event__line">
            {ev.payload.assignee_id === null || ev.payload.assignee_id === undefined
              ? t('Unassigned.')
              : t('Assigned to {assignee_name}.', { assignee_name: ev.payload.assignee_name ?? agentName })}
          </span>
        )}
        {ev.type === 'comment' && (
          <div
            className={`comment comment--${ev.actor_type === 'agent' ? (ev.visibility === 'internal' ? 'internal' : 'agent') : 'requester'}`}
          >
            <span className="comment__tag mono">
              {ev.payload.other_sender
                ? t('BY EMAIL FROM {other_sender} — NOT THE REQUESTER, KEPT INTERNAL', { other_sender: orErased(ev.payload.other_sender).toUpperCase() })
                : ev.visibility === 'internal'
                  ? t('INTERNAL NOTE')
                  : ev.actor_type === 'agent'
                    ? t('PUBLIC REPLY')
                    : t('REQUESTER')}
            </span>
            {orErased(ev.payload.body ?? '')}
            <AttachmentList attachments={ev.attachments} href={fileHref} />
          </div>
        )}
      </div>
    </div>
  );
}

function SlaRows({ label, leg }: { label: string; leg: SlaLeg }) {
  return (
    <>
      <div className="panel__row">
        <span className="mono">{label}</span>
        <SlaBadge leg={leg} />
      </div>
      <div className="panel__row">
        <span className="mono" style={{ color: 'var(--fg-mute)' }}>
          {leg.state === 'paused' ? t('DUE IF IT RAN NOW') : t('DUE')}
        </span>
        <span className="mono" style={{ fontSize: 11 }} title={fmtDateTime(leg.due_at)}>
          {fmtRelative(leg.due_at)}
        </span>
      </div>
      {leg.remaining_minutes !== null && (
        <div className="panel__row">
          <span className="mono" style={{ color: 'var(--fg-mute)' }}>{t('LEFT')}</span>
          <span className="mono" style={{ fontSize: 11 }}>
            {leg.business_hours ? t('{time} BUSINESS HOURS', { time: fmtMinutes(leg.remaining_minutes) }) : fmtMinutes(leg.remaining_minutes)}
          </span>
        </div>
      )}
    </>
  );
}

export function TicketDetail({ ticketRef, config, agents, onBack, onAuthLost }: Props) {
  const [ticket, setTicket] = useState<TicketDetailData | null>(null);
  const [error, setError] = useState('');
  const [reply, setReply] = useState('');
  const [visibility, setVisibility] = useState<'public' | 'internal'>('public');
  const [files, setFiles] = useState<File[]>([]);
  const [canned, setCanned] = useState<CannedResponse[]>([]);
  const [cannedId, setCannedId] = useState<number | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  // Status, priority and assignment stay visible as state; only an agent who
  // can edit may change them.
  const mayEdit = useCan();

  const load = useCallback(async () => {
    try {
      setTicket(await api.ticket(ticketRef));
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load the ticket'));
    }
  }, [ticketRef, onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    api
      .canned()
      .then((r) => setCanned(r.canned_responses.filter((c) => c.active)))
      .catch(() => setCanned([]));
  }, []);

  async function applyCanned(id: number) {
    try {
      const filled = await api.renderCanned(ticketRef, id);
      setReply(filled.body);
      setCannedId(filled.canned_id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('Could not fill the canned response'));
    }
  }

  async function act(fn: () => Promise<TicketDetailData>) {
    setBusy(true);
    setError('');
    try {
      setTicket(await fn());
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof ApiError ? err.message : t('Action failed'));
    } finally {
      setBusy(false);
    }
  }

  async function sendComment() {
    if (reply.trim() === '') return;
    const uploads = await toUploads(files);
    await act(() => api.comment(ticketRef, reply, visibility, uploads, cannedId));
    setReply('');
    setFiles([]);
    setCannedId(undefined);
  }

  if (!ticket) {
    return (
      <div>
        <button className="backlink mono" onClick={onBack}>
          {t('← BACK TO QUEUE')}
        </button>
        {error ? <div className="resource__error mono" role="alert">{error}</div> : <div className="boot mono">{t('LOADING…')}</div>}
      </div>
    );
  }

  // Nobody is left to answer: the server takes nothing more on such a ticket.
  const erased = ticket.erased_at !== null;
  const canEdit = mayEdit && !erased;
  const agentName = ticket.assignee_name ?? '';
  const fileHref = (id: number) => api.attachmentUrl(ticket.ref, id);
  const opening = ticket.events.find((e) => e.type === 'created');

  return (
    <div>
      <button className="backlink mono" onClick={onBack}>
        {t('← BACK TO QUEUE')}
      </button>

      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('{ref} · {channel} INTAKE', { ref: ticket.ref, channel: channelLabel(ticket.channel) })}</div>
          <h1 className="resource__title">{orErased(ticket.subject)}</h1>
          <p className="resource__desc">
            {erased
              ? t('Requester erased {at} by {name} — the ticket takes nothing more · opened {opened}', { at: fmtDateTime(ticket.erased_at), name: ticket.erased_by, opened: fmtDateTime(ticket.created_at) })
              : t('{name} · {email} · opened {opened}', { name: ticket.requester_name, email: ticket.requester_email, opened: fmtDateTime(ticket.created_at) })}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="detail">
        <div className="detail__main">
          <div className="panel">
            <div className="panel__title mono">{t('ORIGINAL MESSAGE')}</div>
            <div className="comment comment--requester">
              {orErased(ticket.body)}
              <AttachmentList attachments={opening?.attachments ?? []} href={fileHref} />
            </div>
          </div>

          <div className="section-title mono">{t('TIMELINE · APPEND-ONLY')}</div>
          <div className="thread">
            {ticket.events.map((ev) => (
              <EventRow key={ev.id} ev={ev} agentName={agentName} fileHref={fileHref} />
            ))}
          </div>

          {canEdit && (
            <div className="composer">
              <div className="composer__tabs">
                <button
                  className={`chooser__btn ${visibility === 'public' ? 'is-active' : ''}`}
                  onClick={() => setVisibility('public')}
                >
                  {t('PUBLIC REPLY')}
                </button>
                <button
                  className={`chooser__btn ${visibility === 'internal' ? 'is-active' : ''}`}
                  onClick={() => setVisibility('internal')}
                >
                  {t('INTERNAL NOTE')}
                </button>
              </div>
              {canned.length > 0 && (
                <select aria-label={t('Canned response')} className="field__input composer__canned" value="" onChange={(e) => e.target.value && void applyCanned(Number(e.target.value))}>
                  <option value="">{t('Start from a canned response…')}</option>
                  {canned.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.title}
                    </option>
                  ))}
                </select>
              )}
              <textarea aria-label={visibility === 'internal' ? t('Internal note') : t('Reply')}
                className="field__input"
                value={reply}
                onChange={(e) => {
                  setReply(e.target.value);
                  if (e.target.value === '') setCannedId(undefined);
                }}
                placeholder={
                  visibility === 'public'
                    ? t('Reply to the requester — visible on their status page…')
                    : t('Internal note — never shown to the requester…')
                }
              />
              <FilePicker files={files} onChange={setFiles} maxBytes={config.attachments.max_bytes} perMessage={config.attachments.per_message} disabled={busy} />
              <div className="composer__actions">
                <button className="btn btn--primary" onClick={() => void sendComment()} disabled={busy || reply.trim() === ''}>
                  {visibility === 'public' ? t('POST REPLY →') : t('ADD NOTE →')}
                </button>
              </div>
            </div>
          )}
        </div>

        <aside className="detail__side">
          <div className="panel">
            <div className="panel__title mono">{t('STATE')}</div>
            <div className="panel__row">
              <span className="mono">{t('STATUS')}</span>
              <StatusBadge status={ticket.status} />
            </div>
            <div className="panel__row">
              <span className="mono">{t('PRIORITY')}</span>
              <PriorityBadge priority={ticket.priority} />
            </div>
            <div className="panel__row">
              <span className="mono">{t('ASSIGNEE')}</span>
              <span>{ticket.assignee_name ?? '—'}</span>
            </div>
          </div>

          <div className="panel">
            <div className="panel__title mono">
              {ticket.sla.policy_version === null ? t('SLA · DERIVED · DEFAULT POLICY') : t('SLA · DERIVED · POLICY V{version}', { version: ticket.sla.policy_version })}
            </div>
            <SlaRows label={t('FIRST RESPONSE')} leg={ticket.sla.first_response} />
            <SlaRows label={t('RESOLUTION')} leg={ticket.sla.resolution} />
          </div>

          {ticket.ratings.length > 0 && (
            <div className="panel">
              <div className="panel__title mono">{t('RATED BY THE REQUESTER')}</div>
              {ticket.ratings.map((r) => (
                <div key={r.id} className="rating-line">
                  <span className="mono rating-stars" aria-label={t('{score} of 5', { score: r.score })}>
                    {'★'.repeat(r.score)}
                    {'☆'.repeat(5 - r.score)}
                  </span>
                  <span className="mono table__id">{fmtDateTime(r.created_at)}</span>
                  {r.comment && <p className="rating-comment">{r.comment}</p>}
                </div>
              ))}
            </div>
          )}

          <div className="panel">
            <div className="panel__title mono">{t('SET STATUS')}</div>
            <div className="chooser">
              {config.statuses.map((s: Status) => {
                const allowed = s === ticket.status || ticket.allowed_transitions.includes(s);
                return (
                  <button
                    key={s}
                    className={`chooser__btn ${s === ticket.status ? 'is-active' : ''}`}
                    disabled={busy || s === ticket.status || !allowed || !canEdit}
                    onClick={() => void act(() => api.setStatus(ticketRef, s))}
                  >
                    {statusLabel(s)}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="panel">
            <div className="panel__title mono">{t('SET PRIORITY')}</div>
            <div className="chooser">
              {config.priorities.map((p: Priority) => (
                <button
                  key={p}
                  className={`chooser__btn ${p === ticket.priority ? 'is-active' : ''}`}
                  disabled={busy || p === ticket.priority || !canEdit}
                  onClick={() => void act(() => api.setPriority(ticketRef, p))}
                >
                  {priorityLabel(p)}
                </button>
              ))}
            </div>
          </div>

          <div className="panel">
            <div className="panel__title mono">{t('ASSIGN')}</div>
            <div className="chooser">
              <button
                className={`chooser__btn ${ticket.assignee_id === null ? 'is-active' : ''}`}
                disabled={busy || ticket.assignee_id === null || !canEdit}
                onClick={() => void act(() => api.assign(ticketRef, null))}
              >
                {t('UNASSIGNED')}
              </button>
              {agents.map((a) => (
                <button
                  key={a.id}
                  className={`chooser__btn ${ticket.assignee_id === a.id ? 'is-active' : ''}`}
                  disabled={busy || ticket.assignee_id === a.id || !canEdit}
                  onClick={() => void act(() => api.assign(ticketRef, a.id))}
                >
                  {a.name}
                </button>
              ))}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
