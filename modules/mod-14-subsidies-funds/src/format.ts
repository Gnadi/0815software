export { fmtEur } from '../shared/money';

/** "2026-07-09 09:25" from an ISO timestamp. */
export function fmtDateTime(iso: string): string {
  return iso.replace('T', ' ').replace(/(:\d{2})?Z$/, '').slice(0, 16);
}

/** "2026-07-09" from an ISO timestamp or date. */
export function fmtDate(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * Today on the viewer's own calendar, "YYYY-MM-DD" — the default of a date
 * field. Never `toISOString()`, the UTC day: at 00:30 in Vienna that is
 * still yesterday.
 */
export function localToday(now: number = Date.now()): string {
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Signed relative distance in days from today to a YYYY-MM-DD date, e.g.
 * "in 12d", "today", "5d ago". Used to render deadline distances. Counted
 * in calendar days from the viewer's today, not from a UTC end of day.
 */
export function fmtDaysUntil(date: string, now: number = Date.now()): string {
  const deltaDay = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${localToday(now)}T00:00:00Z`)) / 86_400_000);
  if (deltaDay === 0) return 'today';
  return deltaDay > 0 ? `in ${deltaDay}d` : `${Math.abs(deltaDay)}d ago`;
}

/** Parse a euros text field ("1.234,56" or "1234.56") into integer cents. */
export function eurosToCents(text: string): number | null {
  const cleaned = text.trim().replace(/\s/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.');
  if (cleaned === '' || !/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  return Math.round(Number(cleaned) * 100);
}

/** Plain "1234.56" euros string from integer cents, for editable inputs. */
export function centsToInput(cents: number): string {
  return (cents / 100).toFixed(2);
}

const OBLIGATION_LABELS: Record<string, string> = {
  done: 'DONE',
  overdue: 'OVERDUE',
  at_risk: 'AT RISK',
  upcoming: 'UPCOMING',
};

export function stateLabel(state: string): string {
  return OBLIGATION_LABELS[state] ?? state.toUpperCase();
}
