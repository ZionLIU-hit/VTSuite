import { useSearchHighlight } from '../../vtsuite-library-ui/src/search-highlight.js';
import React, { useMemo, useState } from 'react';
import { controlParameterRows, controlSceneGroups } from '../../vtsuite-telecommand-ui/src/control-parameters.js';
import { valueText } from '../../vtsuite-telecommand-ui/src/command-value-editor.js';
import { Dialog } from './components.js';
import type { Json } from './model.js';

const pageSize = 10;

// Only the view is paged. The parent still edits and validates the complete set.
export function parameterIndex(fields: Json[], control: boolean) {
  const rows = fields.map((field, index) => ({ field, index, fieldId: String(index) }));
  return { rows, groups: control ? controlSceneGroups(rows) : [] };
}

export function parameterPage({ rows, groups }: ReturnType<typeof parameterIndex>,
    group: number, query: string, requested: number) {
  const matches = controlParameterRows(rows, groups[group], query);
  const pages = Math.ceil(matches.length / pageSize);
  const page = Math.max(0, Math.min(requested, pages - 1));
  return { rows: matches.slice(page * pageSize, (page + 1) * pageSize), total: matches.length, pages, page };
}

export function ParameterPages({ fields, control = false, className, children, onNavigate, append }: {
  fields: Json[]; control?: boolean; className: string; append?:React.ReactNode;
  children(field: Json, index: number, highlight: ReturnType<typeof useSearchHighlight>): React.ReactNode; onNavigate?(): void;
}) {
  const index = useMemo(() => parameterIndex(fields, control), [fields, control]);
  const [group, setGroup] = useState(0);
  const [query, setQuery] = useState('');
  const highlight = useSearchHighlight(query);
  const [requested, setPage] = useState(0);
  const previousLength=React.useRef(fields.length);
  React.useEffect(()=>{
    if(append && fields.length>previousLength.current){
      setQuery('');setPage(Math.floor((fields.length-1)/pageSize));
    }
    if(fields.length<=pageSize)setQuery('');
    previousLength.current=fields.length;
  },[fields.length,!!append]);
  const { groups } = index;
  const { rows, total, pages, page } = useMemo(() => parameterPage(index, group, query, requested),
    [index, group, query, requested]);
  const navigate = (to: number) => { setPage(to); onNavigate?.(); };
  return <>
    {(groups.length > 0 || fields.length > pageSize) &&
      <div className="vt-field-pages" role="group" aria-label="本步参数筛选">
        {!!groups.length && <select aria-label="场景分组" value={groups[group] ? group : -1}
          onChange={e => { setGroup(Number(e.target.value)); navigate(0); }}>
          <option value={-1}>全部场景</option>
          {groups.map((g, i) => <option key={g.start} value={i}>{g.label}</option>)}
        </select>}
        <input type="search" aria-label="搜索本步参数" placeholder="搜索参数、单位或说明" value={query}
          onChange={e => { setQuery(e.target.value); navigate(0); }}/>
        <small aria-live="polite">{total === fields.length ? total : total + ' / ' + fields.length} 项</small>
        {pages > 1 && <span>
          <button type="button" aria-label="上一页参数" disabled={!page} onClick={() => navigate(page - 1)}>‹</button>
          <select aria-label="参数页码" value={page} onChange={e => navigate(Number(e.target.value))}>
            {Array.from({ length: pages }, (_, i) => <option key={i} value={i}>{i + 1} / {pages}</option>)}
          </select>
          <button type="button" aria-label="下一页参数" disabled={page + 1 === pages} onClick={() => navigate(page + 1)}>›</button>
        </span>}
      </div>}
    {!rows.length && !!fields.length && <small className="vt-test-muted">没有匹配的参数</small>}
    {(rows.length>0 || append) && <div className={className}>{rows.map(({ field, index }) => children(field, index, highlight))}{append}</div>}
  </>;
}

export function FixedValue({ label, field }: { label: string; field: Json }) {
  const [open, setOpen] = useState(false);
  const value = valueText(field.fixed_value);
  if (value.length <= 32) return <span className="vtc-fixed-value" title={value}>{value}</span>;
  const hex = value.replace(/\s/g, '');
  const size = String(field.input_type).toLowerCase() === 'hex' && /^(?:[a-f\d]{2})+$/i.test(hex)
    ? hex.length / 2 + ' B' : value.length + ' 字符';
  return <>
    <button type="button" className="vt-fixed-summary" aria-label={'查看固定值 ' + label + '，' + size}
      onClick={() => setOpen(true)}>
      <code>{value.slice(0, 8)}…{value.slice(-4)}</code><small>{size}</small><b>查看</b>
    </button>
    {open && <Dialog title={label + ' · 固定值'} close={() => setOpen(false)} className="vt-fixed-detail"
      actions={<button type="button" onClick={() => setOpen(false)}>关闭</button>}>
      <small>{size}</small>
      <textarea readOnly aria-label="完整固定值" spellCheck={false} rows={9} value={value}
        onFocus={e => e.target.select()}/>
    </Dialog>}
  </>;
}
