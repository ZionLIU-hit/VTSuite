import React, { useEffect, useRef, type ReactNode } from 'react';
import styles from './floating-messages.css';

/** Workspace feedback overlays the current view. Form validation stays with its form. */
export function FloatingMessages({ children }: { children: ReactNode }) {
  return <div className="vt-floating-messages"><style>{styles}</style>{children}</div>;
}

export function FloatingMessage({ text, tone = 'info', dismiss, timeout, children }: {
  text?: string;
  tone?: 'info' | 'error' | 'warning' | 'progress';
  dismiss?: () => void;
  timeout?: number;
  children?: ReactNode;
}) {
  const action = useRef(dismiss);
  action.current = dismiss;
  useEffect(() => {
    if (!text || !timeout) return;
    const timer = setTimeout(() => action.current?.(), timeout);
    return () => clearTimeout(timer);
  }, [text, timeout]);

  if (!text) return null;
  return <div className="vt-floating-message" data-tone={tone}>
    <span role={tone === 'error' ? 'alert' : 'status'}>{text}</span>
    {children}
    {dismiss && <button type="button" aria-label="关闭消息" onClick={dismiss}>×</button>}
  </div>;
}
