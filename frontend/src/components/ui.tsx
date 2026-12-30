import { LoaderCircle, type LucideIcon } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SelectHTMLAttributes,
} from 'react';
import { ENGINES } from '../lib/engines';
import type { DbType } from '../lib/types';

const BUTTON_STYLES = {
  primary: 'bg-accent text-on-accent font-medium hover:brightness-110',
  secondary: 'bg-raised text-ink border border-line hover:bg-hover',
  ghost: 'text-soft hover:bg-hover hover:text-ink',
  danger: 'bg-bad text-base font-medium hover:brightness-110',
};

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: keyof typeof BUTTON_STYLES;
  icon?: LucideIcon;
  busy?: boolean;
}

export function Button({ variant = 'secondary', icon: Icon, busy, children, className = '', ...props }: ButtonProps) {
  return (
    <button
      type="button"
      {...props}
      disabled={props.disabled || busy}
      className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded px-2.5 whitespace-nowrap disabled:opacity-45 ${BUTTON_STYLES[variant]} ${className}`}
    >
      {busy ? <LoaderCircle size={14} className="animate-spin" /> : Icon && <Icon size={14} />}
      {children}
    </button>
  );
}

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon;
  label: string;
  active?: boolean;
  busy?: boolean;
}

export function IconButton({ icon: Icon, label, active, busy, className = '', ...props }: IconButtonProps) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      {...props}
      className={`inline-flex size-6 shrink-0 items-center justify-center rounded hover:bg-hover hover:text-ink disabled:pointer-events-none disabled:opacity-40 ${active ? 'bg-hover text-accent' : 'text-soft'} ${className}`}
    >
      <Icon size={14} className={busy ? 'animate-spin' : ''} />
    </button>
  );
}

const FIELD = 'h-7 rounded border border-line bg-base px-2 text-ink placeholder:text-faint disabled:opacity-50';

export const Input = ({ className = '', ...props }: InputHTMLAttributes<HTMLInputElement>) => (
  <input autoComplete="off" spellCheck={false} {...props} className={`${FIELD} ${className}`} />
);

export const Select = ({ className = '', ...props }: SelectHTMLAttributes<HTMLSelectElement>) => (
  <select {...props} className={`${FIELD} pr-1 ${className}`} />
);

export function EngineBadge({ type, size = 18 }: { type: DbType; size?: number }) {
  const { badge, color, label } = ENGINES[type];
  return (
    <span
      title={label}
      style={{ width: size, height: size, color, borderColor: color, fontSize: size * 0.52 }}
      className="inline-flex shrink-0 items-center justify-center rounded border font-mono leading-none font-semibold"
    >
      {badge}
    </span>
  );
}

export const Spinner = ({ label }: { label: string }) => (
  <span role="status" className="inline-flex items-center gap-2 text-soft">
    <LoaderCircle size={14} className="animate-spin" /> {label}
  </span>
);

export function LoadingBar({ label, compact = false }: { label?: string; compact?: boolean }) {
  return (
    <div role="progressbar" aria-label={label ?? 'Loading'} className={`flex w-full flex-col ${compact ? '' : 'gap-1.5'}`}>
      {label && (
        <div className="flex items-center gap-2 text-[12px] text-soft">
          <LoaderCircle size={13} className="shrink-0 animate-spin text-accent" />
          <span className="truncate">{label}</span>
        </div>
      )}
      <div className={`loading-bar-track w-full ${compact ? 'h-[2.5px]' : 'h-1.5 rounded-full'}`}>
        <div className="loading-bar-fill" />
      </div>
    </div>
  );
}

export function EmptyState({ title, graphic, children }: { title: string; graphic?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 p-8 text-center">
      {graphic}
      <p className="max-w-sm text-soft">{title}</p>
      {children}
    </div>
  );
}

export const ErrorText = ({ children }: { children: ReactNode }) => (
  <p role="alert" className="font-mono text-[12px] break-words whitespace-pre-wrap text-bad select-text">
    {children}
  </p>
);

/** A modal built on <dialog>, which traps focus and closes on Escape. */
export function Modal({ title, onClose, children, width = 520 }: { title: string; onClose(): void; children: ReactNode; width?: number }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      style={{ width }}
      className="max-h-[90vh] max-w-[94vw] rounded-lg border border-line bg-panel text-ink shadow-2xl"
    >
      <h2 className="border-b border-line px-4 py-3 text-[14px] font-semibold">{title}</h2>
      {children}
    </dialog>
  );
}

/** Returns a pointer handler that reports how far the pointer moved. */
export function useDrag(onMove: (dx: number, dy: number) => void) {
  const latest = useRef(onMove);
  latest.current = onMove;
  return useCallback((event: ReactPointerEvent<HTMLElement>) => {
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    let { clientX, clientY } = event;
    const move = (next: PointerEvent) => {
      latest.current(next.clientX - clientX, next.clientY - clientY);
      ({ clientX, clientY } = next);
    };
    const stop = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', stop);
      handle.removeEventListener('pointercancel', stop);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', stop);
    handle.addEventListener('pointercancel', stop);
  }, []);
}
