import { AlertTriangle, Check, CircleHelp, X } from 'lucide-react';
import { useApp } from '../store/app.store';
import { Button, IconButton, LoadingBar, Modal } from './ui';

export function GlobalLoadingBar() {
  const loadingTasks = useApp((state) => state.loadingTasks);
  if (loadingTasks.length === 0) return null;
  const current = loadingTasks[loadingTasks.length - 1]!;
  return (
    <div className="pointer-events-none relative z-40 h-0 shrink-0">
      <div className="absolute inset-x-0 top-0">
        <LoadingBar compact label={undefined} />
      </div>
      <span className="sr-only">{current.label}</span>
    </div>
  );
}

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
  const isPrimary = confirmation.tone === 'primary';
  const answer = (confirmed: boolean) => {
    set({ confirmation: null });
    confirmation.resolve(confirmed);
  };
  return (
    <Modal title={confirmation.title} onClose={() => answer(false)} width={440}>
      <div className="flex items-start gap-3 px-4 py-4">
        <span
          className={`mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-full ${
            isPrimary ? 'bg-accent/15 text-accent' : 'bg-bad/15 text-bad'
          }`}
        >
          {isPrimary ? <CircleHelp size={17} /> : <AlertTriangle size={17} />}
        </span>
        <p className="min-w-0 flex-1 text-soft">{confirmation.message}</p>
      </div>
      <div className="flex justify-end gap-2 border-t border-line px-4 py-3">
        <Button autoFocus icon={X} onClick={() => answer(false)}>
          {confirmation.cancelLabel ?? 'No'}
        </Button>
        <Button variant={isPrimary ? 'primary' : 'danger'} icon={Check} onClick={() => answer(true)}>
          {confirmation.confirmLabel}
        </Button>
      </div>
    </Modal>
  );
}
