import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { IncomingBillDocument, IncomingMail, IncomingState } from '../../shared/types';
import { api, ApiError, incomingFileUrl, type IncomingList } from '../api';
import { fmtDate, fmtDateTime } from '../when';
import { saidFiles } from '../server-texts';
import { Modal } from './Modal';
import { Pager } from './Pager';
import { said, t } from '../i18n';

/**
 * Supplier invoices that came in by mail (server/bill-mailbox.ts). Nothing
 * here is a bill: somebody opens a document and enters it, or sets it aside
 * and says why. Shown to whoever may enter bills, once a mailbox is read or
 * something of one is still here.
 */

type Tab = IncomingState | 'no_document';

const TABS: { tab: Tab; label: string; count: keyof IncomingList['counts'] }[] = [
  { tab: 'waiting', label: t('WAITING TO BE ENTERED'), count: 'waiting' },
  { tab: 'duplicate', label: t('ALREADY RECEIVED'), count: 'duplicate' },
  { tab: 'billed', label: t('ENTERED'), count: 'billed' },
  { tab: 'set_aside', label: t('SET ASIDE'), count: 'set_aside' },
  { tab: 'no_document', label: t('MAIL WITHOUT AN INVOICE FILE'), count: 'nothing_usable' },
];

const NOTHING: Record<Tab, string> = {
  waiting: t('No supplier invoice waits to be entered.'),
  duplicate: t('No file came twice.'),
  billed: t('None was entered as a bill yet.'),
  set_aside: t('None was set aside.'),
  no_document: t('Every mail brought a file that can be an invoice.'),
};

const PAGE_SIZE = 20;

const sizeOf = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** "Anna Huber <anna@…>", as the mail states it. */
export function senderOf(mail: Pick<IncomingMail, 'from_name' | 'from_address'>): string {
  if (!mail.from_address) return t('no sender');
  return mail.from_name ? `${mail.from_name} <${mail.from_address}>` : mail.from_address;
}

/** Why it does not wait, or what to know before it is entered. */
function history(d: IncomingBillDocument): string | null {
  if (d.on_bill !== null && d.state !== 'billed') return t('The same file is on bill #{number}', { number: d.on_bill });
  const e = d.earlier;
  if (!e || d.state === 'billed') return null;
  const came = t('The same file came on {date}', { date: fmtDate(e.received_at) });
  if (e.state === 'set_aside') return t('{came} — {person} set it aside: {reason}', { came, person: e.decided_by, reason: e.reason });
  return e.state === 'billed' ? t('{came} and became bill #{number}', { came, number: e.bill_id }) : came;
}

interface Props {
  /** Counts up when a bill was saved: the list is read again. */
  saved: number;
  /** The document being opened — reading it may take a while. */
  opening: number | null;
  onOpen: (document: IncomingBillDocument) => void;
  onAuthLost: () => void;
}

export function IncomingDocuments({ saved, opening, onOpen, onAuthLost }: Props) {
  const [tab, setTab] = useState<Tab>('waiting');
  const [offset, setOffset] = useState(0);
  const [list, setList] = useState<IncomingList | null>(null);
  const [mails, setMails] = useState<{ mails: IncomingMail[]; total: number } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [aside, setAside] = useState<IncomingBillDocument | null>(null);
  const [reason, setReason] = useState('');
  const [asideError, setAsideError] = useState('');

  const handle = useCallback(
    (err: unknown, say: (message: string) => void) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else say(err instanceof ApiError && err.details.length > 0 ? err.details.map((d) => d.message).join(' · ') : err instanceof Error ? err.message : t('Request failed'));
    },
    [onAuthLost],
  );

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
      if (tab === 'no_document') {
        // The counts of the tabs come with the documents.
        const [m, l] = await Promise.all([api.incomingMails(params), api.incoming(new URLSearchParams({ limit: '1' }))]);
        setMails(m);
        setList(l);
      } else {
        params.set('state', tab);
        setList(await api.incoming(params));
        setMails(null);
      }
      setError('');
    } catch (err) {
      handle(err, setError);
    }
  }, [tab, offset, handle]);

  useEffect(() => {
    void load();
  }, [load, saved]);

  async function run(action: () => Promise<unknown>, say: (message: string) => void): Promise<void> {
    setBusy(true);
    try {
      await action();
      setAside(null);
      await load();
    } catch (err) {
      handle(err, say);
    } finally {
      setBusy(false);
    }
  }

  if (!list) return error ? <div className="resource__error mono" role="alert">{error}</div> : null;
  const { counts, mailbox } = list;
  if (!mailbox.enabled && Object.values(counts).every((n) => n === 0)) return null;
  const total = tab === 'no_document' ? (mails?.total ?? 0) : list.total;

  return (
    <div className="readbox incoming">
      <div className="incoming__head">
        <span className="mono">{t('INCOMING · BY MAIL · {count} WAITING', { count: counts.waiting })}</span>
        <select
          aria-label={t('Show incoming documents')}
          className="field__input incoming__tab"
          value={tab}
          onChange={(e) => {
            setTab(e.target.value as Tab);
            setOffset(0);
          }}
        >
          {TABS.map((choice) => (
            <option key={choice.tab} value={choice.tab}>
              {choice.label} ({counts[choice.count]})
            </option>
          ))}
        </select>
      </div>
      {mailbox.last_poll && !mailbox.last_poll.ok && (
        <div className="readbox__warn mono" role="alert">
          {t('The mailbox was last asked {time} and could not be read: {problem}', { time: fmtDateTime(mailbox.last_poll.at), problem: said(mailbox.last_poll.error ?? '') })}
        </div>
      )}
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {total === 0 ? (
        <p className="resource__desc">{NOTHING[tab]}</p>
      ) : tab === 'no_document' ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th className="mono">{t('RECEIVED')}</th>
                <th className="mono">{t('MAIL')}</th>
                <th className="mono">{t('WHY NOTHING WAS TAKEN FROM IT')}</th>
              </tr>
            </thead>
            <tbody>
              {mails?.mails.map((m) => (
                <tr key={m.id}>
                  <td className="mono">{fmtDate(m.received_at)}</td>
                  <td>
                    <div className="incoming__cell">
                    <div>{m.subject || t('(no subject)')}</div>
                    <div className="mono table__id">{senderOf(m)}</div>
                    </div>
                  </td>
                  <td>
                    <div className="incoming__cell">{t('{files} — it is still in the mailbox.', { files: saidFiles(m.left_out ?? '') })}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th className="mono">{t('DOCUMENT')}</th>
                <th className="mono">{t('MAIL')}</th>
                <th className="mono">{t('RECEIVED')}</th>
                <th className="mono">{t('ACTIONS')}</th>
              </tr>
            </thead>
            <tbody>
              {list.documents.map((d) => (
                <tr key={d.id}>
                  <td>
                    <div className="incoming__cell">
                    <a className="linklike mono" href={incomingFileUrl(d.id)} title={t('As it arrived · SHA-256 {sha256}', { sha256: d.sha256 })}>
                      {d.filename} ↓
                    </a>
                    <div className="mono table__id">
                      {sizeOf(d.size)}
                      {d.files_in_mail > 1 && ` · ${t('ONE OF {count} IN THIS MAIL', { count: d.files_in_mail })}`}
                    </div>
                    {history(d) && <div className="incoming__note">{history(d)}</div>}
                    </div>
                  </td>
                  <td>
                    <div className="incoming__cell">
                    <div>{d.subject || t('(no subject)')}</div>
                    <div className="mono table__id">{senderOf(d)}</div>
                    {d.left_out && <div className="incoming__note">{t('Not taken over, still in the mailbox: {files}', { files: saidFiles(d.left_out) })}</div>}
                    </div>
                  </td>
                  <td>
                    <div className="mono incoming__dates">
                    {fmtDate(d.received_at)}
                    {d.deleted_on && <div className="table__id">{t('KEPT UNTIL {date}', { date: fmtDate(d.deleted_on) })}</div>}
                    </div>
                  </td>
                  <td>
                    <div className="incoming__cell">
                    {d.state === 'billed' ? (
                      <span>
                        <a className="linklike" href={`/#bills?bill=${d.bill_id}`}>
                            {t('Bill #{number} · {reference}', { number: d.bill_id, reference: d.bill_reference })}
                          </a>
                        <div className="mono table__id">
                          {d.decided_by} · {fmtDateTime(d.decided_at)}
                        </div>
                      </span>
                    ) : d.state === 'set_aside' ? (
                      <>
                        <div>{d.reason}</div>
                        <div className="mono table__id">
                          {d.decided_by} · {fmtDateTime(d.decided_at)}
                        </div>
                        <button className="rowbtn mono" disabled={busy} onClick={() => void run(() => api.reopenIncoming(d.id), setError)}>
                          {t('PUT BACK')}
                        </button>
                      </>
                    ) : (
                      <div className="table__rowactions">
                        <button className="rowbtn mono" disabled={busy || opening !== null} onClick={() => onOpen(d)}>
                          {opening === d.id ? t('OPENING…') : t('OPEN & ENTER')}
                        </button>
                        <button
                          className="rowbtn mono"
                          disabled={busy || opening !== null}
                          onClick={() => {
                            setReason('');
                            setAsideError('');
                            setAside(d);
                          }}
                        >
                          {t('SET ASIDE')}
                        </button>
                      </div>
                    )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Pager offset={offset} limit={PAGE_SIZE} total={total} onOffset={setOffset} />

      {aside && (
        <Modal onClose={() => setAside(null)}>
          <form
            className="modal__card"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              void run(() => api.setIncomingAside(aside.id, reason.trim()), setAsideError);
            }}
          >
            <div className="modal__eyebrow mono">{t('NOT ENTERED AS A BILL')}</div>
            <h2 className="modal__title">{t('Set {filename} aside', { filename: aside.filename })}</h2>
            {asideError && <div className="modal__error mono" role="alert">{asideError}</div>}
            <label className="field">
              <span className="field__label mono">
                {t('WHY')} <span className="field__req">*</span>
              </span>
              <input className="field__input" value={reason} maxLength={300} placeholder={t('Terms and conditions, not an invoice')} onChange={(e) => setReason(e.target.value)} autoFocus />
            </label>
            <p className="resource__desc">
              {t('Kept with your name and deleted after the period set in Settings. An invoice the company owes is entered, not set aside: it has to be kept for years.')}
            </p>
            <div className="modal__actions">
              <button className="btn btn--ghost" type="button" onClick={() => setAside(null)}>
                {t('CANCEL')}
              </button>
              <button className="btn btn--primary" type="submit" disabled={busy || reason.trim() === ''}>
                {t('SET ASIDE →')}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}

/** An XML e-invoice on one line is unreadable; a mark at its start says UTF-16. */
async function textOf(blob: Blob): Promise<string> {
  const bytes = await blob.arrayBuffer();
  const [a, b] = new Uint8Array(bytes.slice(0, 2));
  const encoding = a === 0xff && b === 0xfe ? 'utf-16le' : a === 0xfe && b === 0xff ? 'utf-16be' : 'utf-8';
  return new TextDecoder(encoding).decode(bytes).replace(/>\s*</g, '>\n<').slice(0, 200_000);
}

/**
 * The document beside the form it is entered in. Drawn from its bytes under
 * the type the server found them to be: a PDF by the browser's own viewer, a
 * scan as a picture, and XML as text — never as a page of this site.
 */
export function DocumentPreview({ document: d }: { document: IncomingBillDocument }) {
  const [shown, setShown] = useState<{ url: string } | { text: string } | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let url: string | null = null;
    let left = false;
    (async () => {
      const res = await fetch(incomingFileUrl(d.id), { credentials: 'same-origin' });
      if (!res.ok) throw new Error(t('The document could not be loaded ({status})', { status: res.status }));
      const blob = await res.blob();
      if (left) return;
      if (d.content_type === 'application/pdf' || d.content_type.startsWith('image/')) {
        url = URL.createObjectURL(new Blob([blob], { type: d.content_type }));
        setShown({ url });
      } else {
        const text = await textOf(blob);
        if (!left) setShown({ text });
      }
    })().catch((err: unknown) => !left && setError(err instanceof Error ? err.message : t('The document could not be loaded')));
    return () => {
      left = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [d.id, d.content_type]);

  return (
    <div className="beside__document">
      <a className="linklike mono" href={incomingFileUrl(d.id)}>
        {d.filename} ↓
      </a>
      {error && <div className="modal__error mono" role="alert">{error}</div>}
      {shown && 'text' in shown && <pre className="beside__text">{shown.text}</pre>}
      {shown && 'url' in shown &&
        (d.content_type.startsWith('image/') ? (
          <img className="beside__image" src={shown.url} alt={d.filename} />
        ) : navigator.pdfViewerEnabled === false ? (
          // Most phones: the frame would stay empty, or ask to download.
          <p className="resource__desc">{t('This browser shows no PDF inside a page — open it by its name above.')}</p>
        ) : (
          <iframe className="beside__frame" src={`${shown.url}#navpanes=0`} title={d.filename} />
        ))}
    </div>
  );
}
