import React, { useLayoutEffect, useRef } from 'react';

export const SheetFeedback = React.createContext<string | undefined>(undefined);

export function Sheet({ children, onDismiss, title }: {
  children: React.ReactNode;
  onDismiss: () => void;
  title: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const feedback = React.useContext(SheetFeedback);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const opener = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  return (
    <dialog ref={ref} aria-label={title} className="onyx-modal-backdrop"
      onCancel={event => { event.preventDefault(); onDismiss(); }}
      onClick={event => { if (event.target === event.currentTarget) onDismiss(); }}>
      {children}
      {feedback && (
        <p role="status" className="absolute top-4 inset-x-4 mx-auto max-w-md rounded-xl border border-zinc-600 bg-zinc-900 p-3 text-sm break-words pointer-events-none">
          {feedback}
        </p>
      )}
    </dialog>
  );
}
