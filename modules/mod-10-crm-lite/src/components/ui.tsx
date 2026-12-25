import type { ReactNode } from 'react';
import type { StageInfo } from '../../shared/types';
import { fmtDate } from '../format';
import { said, t } from '../i18n';
import { Modal as Dialog } from './Modal';

export function StageBadge({ stageKey, label }: { stageKey: string; label: string }) {
  return <span className={`badge mono badge--${stageKey}`}>{said(label).toUpperCase()}</span>;
}

const ACTIVITY_LABEL: Record<string, string> = {
  call: t('call'),
  email: t('email'),
  meeting: t('meeting'),
  note: t('note'),
};

export function activityLabel(type: string): string {
  return ACTIVITY_LABEL[type] ?? type;
}

export function ActivityBadge({ type }: { type: string }) {
  return <span className={`badge mono badge--${type}`}>{activityLabel(type)}</span>;
}

export function Field({
  label,
  required,
  error,
  children,
}: {
  label: string;
  required?: boolean;
  error?: string;
  children: ReactNode;
}) {
  return (
    <label className="field">
      <span className="field__label mono">
        {label}
        {required && <span className="field__req"> *</span>}
      </span>
      {children}
      {error && <span className="field__error mono" role="alert">{error}</span>}
    </label>
  );
}

export function Modal({
  eyebrow,
  title,
  error,
  onClose,
  children,
  actions,
}: {
  eyebrow: string;
  title: string;
  error?: string;
  onClose: () => void;
  children: ReactNode;
  actions: ReactNode;
}) {
  return (
    <Dialog onClose={onClose}>
      <div className="modal__card">
        <div className="modal__eyebrow mono">{eyebrow}</div>
        <h2 className="modal__title">{title}</h2>
        {error && <div className="modal__error mono" role="alert">{error}</div>}
        {children}
        <div className="modal__actions">{actions}</div>
      </div>
    </Dialog>
  );
}

/** When a follow-up is due, below the activity that asks for it. */
export function FollowUpDue({ activity }: { activity: { due_date: string | null; done: number } }) {
  if (!activity.due_date) return null;
  const date = fmtDate(activity.due_date);
  return (
    <div className="tl-item__meta mono">
      {activity.done ? t('FOLLOW-UP DUE {date} · DONE', { date }) : t('FOLLOW-UP DUE {date}', { date })}
    </div>
  );
}

/** Ordered active (non-terminal) stages from config. */
export function activeStages(stages: StageInfo[]): StageInfo[] {
  return stages.filter((s) => !s.terminal);
}
