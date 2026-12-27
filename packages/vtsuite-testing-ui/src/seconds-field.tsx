import React, { useState } from 'react';
import { formatSeconds, parseSeconds } from './duration.js';

type Props = { label: string; unitAfter?: boolean; value?: number; minimumMs: number; maximumMs?: number; onChange(valueMs: number): void };

export function SecondsField({ value = 0, minimumMs, maximumMs = 2_147_483_647, label, unitAfter, onChange }: Props) {
  return <SecondsInput label={label} unitAfter={unitAfter} value={formatSeconds(value)} minimumMs={minimumMs} maximumMs={maximumMs}
    onChange={ms => { if (ms != null) onChange(ms); }}/>;
}

// T0/F0 presets are already stored in seconds and can be negative, unlike delays.
export function PresetSecondsField({ label, value, onChange }: {
  label: string; value?: number; onChange(seconds: number | undefined): void;
}) {
  const weekMs = 7 * 86400 * 1000;
  return <SecondsInput label={label} value={value == null ? '' : String(value)} optional
    minimumMs={-weekMs} maximumMs={weekMs} onChange={ms => onChange(ms == null ? undefined : ms / 1000)}/>;
}

function SecondsInput({ label, value, minimumMs, maximumMs, onChange, optional, unitAfter }: {
  label: string; value: string; minimumMs: number; maximumMs: number; optional?: boolean; unitAfter?: boolean;
  onChange(value: number | undefined): void;
}) {
  // Preserve partial decimal typing. Invalid drafts never zero the stored value.
  const [draft, setDraft] = useState<string>();
  const parse = (text: string) => {
    const ms = parseSeconds(text, minimumMs);
    return ms != null && ms <= maximumMs ? ms : undefined;
  };
  const invalid = draft != null && !(optional && draft === '') && parse(draft) == null;
  const messageId = React.useId();
  return <label className="vt-test-field vt-seconds"><span>{label}{!unitAfter && <span className="vt-seconds-inline">（s）</span>}</span>
    <input inputMode="decimal" aria-label={label+'（s）'} value={draft ?? value} aria-invalid={invalid}
      aria-describedby={invalid ? messageId : undefined}
      onChange={event => {
        const text = event.currentTarget.value;
        setDraft(text);
        const ms = parse(text);
        if (ms != null || (optional && text === '')) onChange(ms);
      }}
      onBlur={() => setDraft(undefined)}
      onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}/>
    {unitAfter && <span className="vt-seconds-inline">s</span>}
    {invalid && <small id={messageId} style={{ color: 'var(--vt-test-bad)' }}>
      请输入 {formatSeconds(minimumMs)} 至 {formatSeconds(maximumMs)} 秒，最多三位小数
    </small>}
  </label>;
}
