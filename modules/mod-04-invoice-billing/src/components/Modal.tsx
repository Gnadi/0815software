import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

/**
 * A dialog: the card in `children`, over the dimmed screen.
 *
 * The browser's own <dialog>, opened as a modal, because that brings what a
 * positioned <div> leaves out: the keyboard starts in the dialog, cannot leave
 * it for the screen behind, closes it with Escape, and goes back to the button
 * that opened it; a screen reader says that it is a dialog and what it is called.
 *
 * Shown while it is rendered — `{open && <Modal onClose={…}>…</Modal>}`.
 */
export function Modal({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // Taken while rendering: by the time an effect runs, a field with autoFocus
  // in the dialog already has the focus, and the way back would lead nowhere.
  const [opener] = useState(() => document.activeElement);

  useLayoutEffect(() => {
    const dialog = ref.current!;
    const title = dialog.querySelector('.modal__title');
    if (title) {
      title.id ||= titleId;
      dialog.setAttribute('aria-labelledby', title.id);
    }
    if (!dialog.open) dialog.showModal();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [titleId, opener]);

  return (
    <dialog
      className="modal"
      ref={ref}
      onCancel={(e) => {
        // A file field inside says "cancel" too, when its own window is closed.
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        onClose();
      }}
      // Browsers close on a second Escape whatever the page says; then the
      // state behind it has to follow.
      onClose={(e) => {
        if (!e.currentTarget.open && e.currentTarget.isConnected) onClose();
      }}
    >
      <div className="modal__backdrop" onClick={onClose} />
      {children}
    </dialog>
  );
}
