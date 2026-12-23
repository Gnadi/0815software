import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

/**
 * Something shown over the board — the picker, the account page, a module.
 *
 * Not a <dialog> opened as a modal: that lies above everything the page can
 * draw, so the message at the bottom ("saved", "could not add that") would be
 * hidden behind it. What a dialog brings is done here instead: what lies behind
 * cannot be reached while it is open, Escape closes it, and the focus goes back
 * to where it was.
 */
export function Sheet({ label, className, onClose, children }: { label: string; className: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // Taken while rendering, before a field with autoFocus in here has it.
  const [opener] = useState(() => document.activeElement);

  useLayoutEffect(() => {
    const sheet = ref.current!;
    const behind = [...sheet.parentElement!.children].filter(
      (el): el is HTMLElement => el instanceof HTMLElement && el !== sheet && !el.inert && !el.classList.contains('toast'),
    );
    for (const el of behind) el.inert = true;
    if (!sheet.contains(document.activeElement)) sheet.focus();
    return () => {
      for (const el of behind) el.inert = false;
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [opener]);

  return (
    <div
      className={className}
      role="dialog"
      aria-label={label}
      tabIndex={-1}
      ref={ref}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
      // The dimmed edge around a card, where there is one.
      onClick={(e) => {
        if (className === 'picker' && e.target === e.currentTarget) onClose();
      }}
    >
      {children}
    </div>
  );
}
