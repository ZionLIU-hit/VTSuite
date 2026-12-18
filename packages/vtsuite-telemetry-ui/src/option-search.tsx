import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import React, { useId } from 'react';
import type { Definition } from './controller.js';

// A native <option> can only render text. Keep its keyboard and multi-select
// behavior and show a highlighted preview next to the search field.
export function OptionSearch({ value, onChange, label, placeholder, count, first }: {
  value: string; onChange(value: string): void; label: string; placeholder: string;
  count: number; first?: Definition;
}) {
  const id = useId();
  const highlight = useSearchHighlight(value);
  const preview = first && value.trim()
    ? [...new Set([first.id, first.name, first.variableName, first.sourceSymbol, first.subsystem, first.packetName].filter(Boolean))].join(' · ')
    : '';
  return <div className="vtm-option-search">
    <label htmlFor={id}>搜索遥测</label>
    <div className="vtm-search-field">
      <input id={id} aria-label={label} value={value} onChange={event => onChange(event.target.value)} placeholder={placeholder}/>
      <ClearSearch label={'清空' + label} value={value} onClear={() => onChange('')}/>
    </div>
    {value.trim() && <small className="vtm-search-preview" title={preview}>
      {count ? <>{count} 项 · {highlight(preview)}</> : '没有匹配的遥测'}
    </small>}
  </div>;
}
