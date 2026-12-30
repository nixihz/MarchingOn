import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { s, integer, requestIdSchema, text } from '../../../contracts/codec';
import { Field, WriteStatus, useWrite } from './shared';

export const reasonInput = s.object({ version: integer(1), requestId: requestIdSchema, reason: text(4000) }, true);

export function MaintenanceDialog({ title, description, submit, children, version, destructive, disabled, write, onSubmit, onClose }: {
  title: string; description: ReactNode; submit: string; children?: ReactNode; version?: number;
  destructive?: boolean; disabled?: boolean; write: ReturnType<typeof useWrite>;
  onSubmit: (input: FormData) => void; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  useLayoutEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const element = dialog.current;
    element?.showModal();
    if (destructive) cancel.current?.focus();
    return () => {
      element?.close();
      if (previous?.isConnected && !previous.matches(':disabled')) previous.focus();
      else document.querySelector<HTMLElement>('.reuse-tabs [aria-selected=true]')?.focus();
    };
  }, [destructive]);
  return <dialog ref={dialog} className="task-dialog reuse-dialog" aria-labelledby={titleId} aria-describedby={descriptionId}
    onCancel={event => { event.preventDefault(); if (!write.busy) onClose(); }}>
    <form onSubmit={event => {
      event.preventDefault();
      if (!disabled && !write.busy && !write.pending) onSubmit(new FormData(event.currentTarget));
    }}>
      <header className="dialog-header"><h2 id={titleId}>{title}</h2></header>
      <div className="dialog-body">
        <p id={descriptionId} className="form-hint">{description}</p>
        {children}
        <WriteStatus write={write} />
      </div>
      <footer className="dialog-footer"><span>{version ? `基于修订 ${version}` : ''}</span><div>
        <button ref={cancel} type="button" className="button" disabled={write.busy} onClick={onClose}>取消</button>
        <button type="submit" className={`button ${destructive ? 'destructive' : 'primary'}`}
          disabled={disabled || write.busy || Boolean(write.pending)}>{write.busy ? '正在处理…' : submit}</button>
      </div></footer>
    </form>
  </dialog>;
}

export function MaintenanceReason() {
  return <Field label="操作原因"><textarea name="reason" required maxLength={4000} rows={3} /></Field>;
}
