import { useEffect, useId, useRef, type ReactNode } from 'react';
import { IconClose } from './icons';

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  variant?: 'modal' | 'drawer-left' | 'drawer-right';
  children: ReactNode;
}

export function Dialog({
  open,
  onClose,
  title,
  variant = 'modal',
  children,
}: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Fallback light-dismiss for browsers without HTMLDialogElement.prototype.closedBy
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;

    const outside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    const onDown = (e: PointerEvent) => {
      pressedOutside = outside(e);
    };
    const onUp = (e: PointerEvent) => {
      if (pressedOutside && outside(e)) dialog.close();
    };
    dialog.addEventListener('pointerdown', onDown);
    dialog.addEventListener('pointerup', onUp);
    return () => {
      dialog.removeEventListener('pointerdown', onDown);
      dialog.removeEventListener('pointerup', onUp);
    };
  }, []);

  const className =
    variant === 'modal'
      ? 'app-dialog'
      : `app-dialog app-dialog--${variant}`;

  return (
    <dialog
      ref={ref}
      className={className}
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, string>)}
      onClose={() => {
        if (ref.current) ref.current.returnValue = '';
        onClose();
      }}
    >
      <div className="dialog-header">
        <h2 id={titleId} className="dialog-title">{title}</h2>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          onClick={() => ref.current?.close()}
          aria-label="關閉"
        >
          <IconClose />
        </button>
      </div>
      <div className="dialog-body">{children}</div>
    </dialog>
  );
}
