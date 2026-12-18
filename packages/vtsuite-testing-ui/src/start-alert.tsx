import React, { useEffect, useId, useRef } from 'react';

export function startError(reason: unknown): string {
  if (reason && typeof reason === 'object' && 'code' in reason && reason.code === 'TELEMETRY_NOT_LISTENING')
    return 'TELEMETRY_NOT_LISTENING';
  return reason instanceof Error ? reason.message : String(reason);
}

export function needsReception(error: string) {
  return /TELEMETRY_NOT_LISTENING|主动执行前请开始接收遥测/.test(error);
}

export function TelemetryStartAlert({ dismiss }: { dismiss(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const title = useId(), description = useId();
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="vt-telemetry-start-alert" role="alertdialog"
      aria-labelledby={title} aria-describedby={description}
      onCancel={event => { event.preventDefault(); dismiss(); }}
      onKeyDown={event => event.stopPropagation()}>
    <strong id={title}>无法启动执行</strong>
    <p id={description}>主动执行前请先开始接收遥测，然后重新启动测试。</p>
    <button type="button" onClick={dismiss}>知道了</button>
  </dialog>;
}
