import { fmtTime, localDate } from './when';

/** A moment as `<input type="datetime-local">` takes it: always 2026-12-08T09:30, never as the reader's language writes a day. */
export const momentInput = (iso: string): string => `${localDate(new Date(iso))}T${fmtTime(iso)}`;
