import { X } from 'lucide-react';
import { useApp } from '../store/app.store';
import { Button, IconButton, Modal } from './ui';

export function Toasts() {
  const toasts = useApp((state) => state.toasts);
  const dismiss = useApp((state) => state.dismissToast);
  return (
    <div aria-live="polite" className="pointer-events-none fixed top-20 right-3 z-50 flex w-96 max-w-[calc(100vw-24px)] flex-col gap-2">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`pointer-events-auto flex items-start gap-2 rounded border bg-raised px-3 py-2 shadow-lg ${toast.kind === 'error' ? 'border-bad' : 'border-line'}`}
        >
          <p className="min-w-0 flex-1 py-0.5 break-words select-text">{toast.message}</p>
          <IconButton icon={X} label="Dismiss" onClick={() => dismiss(toast.id)} />
        </div>
      ))}
    </div>
  );
}

export function ConfirmDialog() {
  const confirmation = useApp((state) => state.confirmation);
  const set = useApp((state) => state.set);
  if (!confirmation) return null;
  const answer = (confirmed: boolean) => {
    set({ confirmation: null });
    confirmation.resolve(confirmed);
  };
  return (
    <Modal title={confirmation.title} onClose={() => answer(false)} width={420}>
      <p className="px-4 py-4 text-soft">{confirmation.message}</p>
      <div className="flex justify-end gap-2 border-t border-line px-4 py-3">
        <Button autoFocus onClick={() => answer(false)}>
          Cancel
        </Button>
        <Button variant="danger" onClick={() => answer(true)}>
          {confirmation.confirmLabel}
        </Button>
      </div>
    </Modal>
  );
}
