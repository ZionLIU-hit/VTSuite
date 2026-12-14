import React, { useRef, useState } from 'react';

export interface TelemetryChip {
  /** Stable, complete telemetry identity. Never shown to the user. */
  key: string;
  name: string;
  telemetryId?: string;
}

export function TelemetryChipList({ items, ariaLabel, onRemove }: {
  items: TelemetryChip[];
  ariaLabel: string;
  onRemove(key: string): void;
}) {
  const [selectedKey, setSelectedKey] = useState<string>();
  const chips = useRef(new Map<string, HTMLDivElement>());

  const remove = (key: string, index: number) => {
    setSelectedKey(undefined);
    onRemove(key);
    const next = items[index + 1] ?? items[index - 1];
    if (next) requestAnimationFrame(() => chips.current.get(next.key)?.focus());
  };

  return <div
    className="vh-telemetry-chips"
    role="list"
    aria-label={ariaLabel}
  >
    {items.map((item, index) => {
      const selected = selectedKey === item.key;
      const displayName = item.name || '未命名遥测';
      const tooltip = [displayName, item.telemetryId].filter(Boolean).join('\n');
      const accessibleName = [displayName, item.telemetryId].filter(Boolean).join(' · ');
      return <div
        key={item.key}
        ref={element => {
          if (element) chips.current.set(item.key, element);
          else chips.current.delete(item.key);
        }}
        className={'vh-telemetry-chip' + (selected ? ' is-selected' : '')}
        role="listitem"
        data-selected={selected || undefined}
        aria-label={accessibleName}
        title={tooltip}
        tabIndex={selected || (!selectedKey && index === 0) ? 0 : -1}
        onFocus={() => setSelectedKey(item.key)}
        onClick={event => {
          if ((event.target as Element).closest('button')) return;
          setSelectedKey(item.key);
        }}
        onKeyDown={event => {
          const currentIndex = items.findIndex(candidate => candidate.key === item.key);
          if (event.key === 'Delete' || event.key === 'Backspace') {
            event.preventDefault();
            remove(item.key, currentIndex);
          } else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
            event.preventDefault();
            const delta = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
            const next = items[currentIndex + delta];
            if (next) {
              setSelectedKey(next.key);
              chips.current.get(next.key)?.focus();
            }
          }
        }}>
        <span className="vh-telemetry-chip-name">{displayName}</span>
        <small className="vh-telemetry-chip-id">{item.telemetryId}</small>
        <button
          type="button"
          className="vh-telemetry-chip-remove"
          aria-label={'移除 ' + (item.telemetryId || displayName)}
          title={'移除 ' + (item.telemetryId || displayName)}
          onClick={() => remove(item.key, index)}>×</button>
      </div>;
    })}
  </div>;
}
