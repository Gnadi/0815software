import { useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import type { Draft } from './AgentForm';
import { Head, when } from './common';
import { said, t } from '../i18n';

/** How the demo model's lines begin (server/demo-interview.ts): ours, so they are translated. A real model's words are shown as it wrote them. */
const DEMO = '(Demo) ';

type Answer = Awaited<ReturnType<typeof api.interview>>;

/**
 * "New agent" as a conversation (plan § 9). The model asks what is open and
 * proposes the form; nothing is saved here — "Take over into the form" hands the draft
 * to the form, where the person checks and saves it.
 */
export function InterviewView({ onDraft, onSkip, onAuthLost }: { onDraft: (draft: Draft) => void; onSkip: () => void; onAuthLost: () => void }) {
  const [messages, setMessages] = useState<{ role: 'user' | 'assistant'; content: string }[]>([]);
  const [text, setText] = useState('');
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function send(event: FormEvent) {
    event.preventDefault();
    if (text.trim() === '' || busy) return;
    const next = [...messages, { role: 'user' as const, content: text.trim() }];
    setMessages(next);
    setText('');
    setBusy(true);
    setError('');
    try {
      const a = await api.interview(next);
      setAnswer(a);
      setMessages([...next, { role: 'assistant', content: a.reply }]);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setError(err instanceof ApiError ? said(err.message) : t('No answer'));
      setMessages(messages);
      setText(next[next.length - 1]!.content);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <button className="backlink mono" onClick={onSkip}>
        {t('← NO CONVERSATION, STRAIGHT TO THE FORM')}
      </button>
      <Head eyebrow={t('NEW AGENT')} title={t('What should your agent do?')} />
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {messages.length === 0 && (
        <p className="resource__desc">
          {t('Describe the task in one or two sentences — the more precise, the fewer questions. An agent reads data you may see yourself and writes you a report. It changes nothing without your yes and does not decide about people.')}
        </p>
      )}
      <div className="chat">
        {messages.map((m, i) => (
          <div key={i} className={`chat__msg chat__msg--${m.role}`}>
            {m.role === 'assistant' && m.content.startsWith(DEMO) ? said(m.content) : m.content}
          </div>
        ))}
        {busy && <div className="chat__msg chat__msg--assistant mono">…</div>}
      </div>
      {answer && (
        <div className="draft">
          <div className="section-title mono">{answer.model ? t('DRAFT · {model}', { model: said(answer.model.label) }) : t('DRAFT')}</div>
          <div>
            <strong>{answer.draft.title || '—'}</strong>
          </div>
          <div className="note-cell">{answer.draft.goal}</div>
          {answer.draft.tools.length > 0 && <div className="note-cell mono">{answer.draft.tools.join(' · ')}</div>}
          {answer.next_runs.length > 0 && <div className="note-cell">{t('Next runs: {dates}', { dates: answer.next_runs.map(when).join(' · ') })}</div>}
          {answer.notes.map((n) => (
            <div key={n} className="field__hint">
              {said(n)}
            </div>
          ))}
          <button className={`btn${answer.done ? ' btn--primary' : ''}`} onClick={() => onDraft(answer.draft)}>
            {t('TAKE OVER INTO THE FORM')}
          </button>
        </div>
      )}
      <form className="toolbar" onSubmit={(e) => void send(e)}>
        <textarea aria-label={t('Message')} className="field__input chat__input" rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder={t('e.g. Every Monday: which offers expire this week?')} />
        <button className="btn btn--primary" type="submit" disabled={busy || text.trim() === ''}>
          {t('SEND')}
        </button>
      </form>
    </section>
  );
}
