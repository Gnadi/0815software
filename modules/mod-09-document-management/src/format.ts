import type { DocumentEvent, GlobalRole, MatterRole } from '../shared/types';
import { t, tn } from './i18n';
import { fmtDate } from './when';

export { fmtDate as formatDate, fmtDateTime as formatDateTime } from './when';

// Roles are data: compared and sent in English. Only what a person reads comes from here.
const MATTER_ROLE: Record<MatterRole, string> = { viewer: t('viewer'), editor: t('editor'), owner: t('owner') };
const GLOBAL_ROLE: Record<GlobalRole, string> = { admin: t('admin'), member: t('member') };
export const matterRole = (role: MatterRole): string => MATTER_ROLE[role];
export const globalRole = (role: GlobalRole): string => GLOBAL_ROLE[role];

const RETENTION = /^(?:No retention class|([^]*) \((\d+) years\))(?:, dated (\d{4}-\d\d-\d\d))?$/;
const LINK = /^Link #(\d+)(?:: (?:current version|version (\d+)), until (\d{4}-\d\d-\d\d)(, password)?(?:, (\d+) downloads)?(?: — ([^]*))?)?$/;

/**
 * A decision as its reader's language says it. The history keeps the English
 * line it was written with (server/retention.ts, shares.ts); what this does not
 * recognise, and every reason somebody typed, is shown as it stands.
 */
export function eventText({ kind, detail }: Pick<DocumentEvent, 'kind' | 'detail'>): string {
  if (kind === 'retention_set') {
    const m = RETENTION.exec(detail);
    if (!m) return detail;
    const [, name, years, date] = m;
    const cls = name === undefined ? t('No retention class') : t('{name} ({years} years)', { name, years });
    return date ? t('{what}, dated {date}', { what: cls, date: fmtDate(date) }) : cls;
  }
  if (kind === 'share_created' || kind === 'share_revoked') {
    const m = LINK.exec(detail);
    if (!m) return detail;
    const [, id, version, until, password, downloads, note] = m;
    if (!until) return t('Link #{id}', { id });
    const terms = [
      version ? t('Link #{id}: version {version}, until {date}', { id, version, date: fmtDate(until) }) : t('Link #{id}: current version, until {date}', { id, date: fmtDate(until) }),
      password && t('password'),
      downloads && tn(Number(downloads), '{n} download', '{n} downloads'),
    ];
    return terms.filter(Boolean).join(', ') + (note ? ` — ${note}` : '');
  }
  return detail;
}
