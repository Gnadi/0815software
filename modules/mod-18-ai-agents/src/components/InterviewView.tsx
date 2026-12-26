import { useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import type { Draft } from './AgentForm';
import { Head, when } from './common';

type Answer = Awaited<ReturnType<typeof api.interview>>;

/**
 * "Neuer Agent" as a conversation (plan § 9). The model asks what is open and
 * proposes the form; nothing is saved here — "Ins Formular" hands the draft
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
      setError(err instanceof ApiError ? err.message : 'Keine Antwort');
      setMessages(messages);
      setText(next[next.length - 1]!.content);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <button className="backlink mono" onClick={onSkip}>
        ← OHNE GESPRÄCH, DIREKT ZUM FORMULAR
      </button>
      <Head eyebrow="NEUER AGENT" title="Was soll dein Agent erledigen?" />
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {messages.length === 0 && (
        <p className="resource__desc">
          Beschreibe die Aufgabe in einem oder zwei Sätzen — je genauer, desto weniger Rückfragen. Ein Agent liest Daten, die du selbst sehen darfst, und schreibt dir einen Bericht. Er ändert nichts und entscheidet nicht über Menschen.
        </p>
      )}
      <div className="chat">
        {messages.map((m, i) => (
          <div key={i} className={`chat__msg chat__msg--${m.role}`}>
            {m.content}
          </div>
        ))}
        {busy && <div className="chat__msg chat__msg--assistant mono">…</div>}
      </div>
      {answer && (
        <div className="draft">
          <div className="section-title mono">ENTWURF{answer.model ? ` · ${answer.model.label}` : ''}</div>
          <div>
            <strong>{answer.draft.title || '—'}</strong>
          </div>
          <div className="note-cell">{answer.draft.goal}</div>
          {answer.draft.tools.length > 0 && <div className="note-cell mono">{answer.draft.tools.join(' · ')}</div>}
          {answer.next_runs.length > 0 && <div className="note-cell">Nächste Läufe: {answer.next_runs.map((r) => when(r)).join(' · ')}</div>}
          {answer.notes.map((n) => (
            <div key={n} className="field__hint">
              {n}
            </div>
          ))}
          <button className={`btn${answer.done ? ' btn--primary' : ''}`} onClick={() => onDraft(answer.draft)}>
            INS FORMULAR ÜBERNEHMEN
          </button>
        </div>
      )}
      <form className="toolbar" onSubmit={(e) => void send(e)}>
        <textarea aria-label="Nachricht" className="field__input chat__input" rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder="z. B. Jeden Montag: welche Angebote laufen diese Woche ab?" />
        <button className="btn btn--primary" type="submit" disabled={busy || text.trim() === ''}>
          SENDEN
        </button>
      </form>
    </section>
  );
}
