import React, { useMemo } from 'react';

// Keep the original cell value when there are no hits. Compile once per query,
// never per row. Text stays text (including regex syntax and HTML fragments).
export function createSearchHighlight(query: string, className?: string) {
  const words = [...new Set(query.trim().split(/\s+/u).filter(Boolean))].sort((a, b) => b.length - a.length);
  const textOf = (value: unknown) => value == null ? '' : String(value);
  if (!words.length) return textOf;
  const pattern = words.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const matcher = new RegExp(pattern, 'giu');
  return (value: unknown) => {
    const text = textOf(value);
    let hit = matcher.exec(text);
    if (!hit) return text;
    const parts: React.ReactNode[] = [];
    let offset = 0;
    do {
      if (hit.index > offset) parts.push(text.slice(offset, hit.index));
      parts.push(<mark className={className} key={hit.index}>{hit[0]}</mark>);
      offset = matcher.lastIndex;
      hit = matcher.exec(text);
    } while (hit);
    if (offset < text.length) parts.push(text.slice(offset));
    return parts;
  };
}

export function useSearchHighlight(query: string) {
  return useMemo(() => createSearchHighlight(query, 'vt-search-hit'), [query]);
}

export function ClearSearch({ value, onClear, label = '清空搜索' }: {
  value: string; onClear(): void; label?: string;
}) {
  const clear = React.useRef<HTMLButtonElement>(null);
  const visible = Boolean(value);
  React.useEffect(() => {
    const button = clear.current, input = button?.previousElementSibling;
    if (!button || !(input instanceof HTMLInputElement) || CSS.supports('anchor-scope: --vt-search-input')) return;
    // Older WebViews have no scoped CSS anchors. Only those need layout reads.
    const align = () => {
      button.style.left = (input.offsetLeft + input.offsetWidth) + 'px';
      button.style.top = (input.offsetTop + input.offsetHeight / 2) + 'px';
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(input);
    if (input.parentElement) observer.observe(input.parentElement);
    window.addEventListener('resize', align);
    return () => { observer.disconnect(); window.removeEventListener('resize', align); };
  }, [visible]);
  if (!visible) return null;
  return <button ref={clear} type="button" className="vt-search-clear" title={label} aria-label={label}
    onMouseDown={event => event.preventDefault()}
    onClick={event => {
      event.stopPropagation();
      const input = event.currentTarget.previousElementSibling;
      onClear();
      if (input instanceof HTMLInputElement) input.focus({ preventScroll: true });
    }}>×</button>;
}
