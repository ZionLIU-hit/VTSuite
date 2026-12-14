import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import { historyVariableKey, MAX_HISTORY_VARIABLES, type HistoryController, type HistoryState, type HistoryVariable } from './controller.js';

export const HISTORY_PICKER_PAGE = 80;

export function historyMatches(variables: HistoryVariable[], query: string) {
  const exact = query.trim().toLocaleLowerCase();
  if (!exact) return variables;
  const matches = createSearchMatcher(query);
  const priority: HistoryVariable[] = [], remaining: HistoryVariable[] = [];
  for (const row of variables) {
    const id = row.telemetryId || row.id;
    if (id.trim().toLocaleLowerCase() === exact) priority.push(row);
    else if (matches([id, row.id, row.name, row.variableName, row.sourceSymbol, row.unit,
      row.packetName, row.packetId, row.subsystem, row.group, row.referenceSourceId, row.sourceId, row.recordingId]))
      remaining.push(row);
  }
  return priority.concat(remaining);
}

export function pickerPlacement(rect: Pick<DOMRect, 'left' | 'width' | 'top' | 'bottom'>, viewportWidth: number,
    viewportHeight: number, count: number): React.CSSProperties {
  const width = Math.min(Math.max(rect.width, 280), Math.max(0, viewportWidth - 16));
  const left = Math.max(8, Math.min(rect.left, viewportWidth - width - 8));
  const below = Math.max(0, viewportHeight - rect.bottom - 10), above = Math.max(0, rect.top - 10);
  const desired = Math.min(360, Math.max(1, count) * 45 + 40);
  const up = below < desired && above > below;
  return { left, width, maxHeight: Math.min(360, up ? above : below),
    ...(up ? { bottom: viewportHeight - rect.top + 2 } : { top: rect.bottom + 2 }) };
}

export function HistoryVariablePicker({ state, controller }: {
  state: Pick<HistoryState, 'variables' | 'variableQuery' | 'selectedVariables' | 'sources' | 'selectedSourceIds' | 'loading'>;
  controller: Pick<HistoryController, 'loadVariables' | 'patch' | 'toggleVariable'>;
}) {
  const root = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null);
  const anchor = useRef<HTMLDivElement>(null), list = useRef<HTMLDivElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false), [count, setCount] = useState(HISTORY_PICKER_PAGE);
  const [active, setActive] = useState(0);
  const hovering = useRef(false);
  const [position, setPosition] = useState<React.CSSProperties>();
  const { variableQuery: query, variables, selectedVariables, selectedSourceIds, sources } = state;
  const matches = useMemo(() => historyMatches(variables, query), [variables, query]);
  const selected = useMemo(() => new Set(selectedVariables.map(historyVariableKey)), [selectedVariables]);
  const sourceNames = useMemo(() => new Map(sources.map(s => [String(s.id), s.displayName || s.name])), [sources]);
  const visible = Math.min(matches.length, count);
  const cursor = Math.min(active, visible - 1);
  const loading = state.loading === '参数目录' || state.loading === '本地录制';

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const blur = () => setOpen(false);
    document.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('blur', blur);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('blur', blur);
    };
  }, [open]);

  useLayoutEffect(() => {
    const element = anchor.current;
    if (!open || !element) return;
    const update = (event?: Event) => {
      if (event?.target === list.current) return;
      const rect = element.getBoundingClientRect();
      if (!rect.width) { setOpen(false); return; }
      setPosition(pickerPlacement(rect, window.innerWidth, window.innerHeight, visible));
    };
    update();
    const observer = new ResizeObserver(() => update());
    observer.observe(element);
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open, visible]);
  useLayoutEffect(() => {
    if (!open || cursor < 0 || hovering.current) return;
    const viewport = list.current;
    const row = viewport?.children[cursor];
    if (!viewport || !row) return;
    const box = viewport.getBoundingClientRect(), item = row.getBoundingClientRect();
    if (item.top < box.top) viewport.scrollTop -= box.top - item.top;
    else if (item.bottom > box.bottom) viewport.scrollTop += item.bottom - box.bottom;
  }, [open, cursor, query, variables]);

  function show() {
    if (!open) {
      hovering.current = false;
      setCount(HISTORY_PICKER_PAGE); setActive(0); setOpen(true);
      if (!variables.length && !state.loading) void controller.loadVariables(selectedSourceIds, { silent: false });
    }
  }
  function clear() {
    controller.patch({ variableQuery: '' });
    input.current?.focus();
    setOpen(false);
  }
  function select(variable: HistoryVariable, toggle = false) {
    const checked = selected.has(historyVariableKey(variable));
    if (!checked && selected.size >= MAX_HISTORY_VARIABLES) return;
    if (toggle || !checked) controller.toggleVariable(variable);
    if (!toggle) clear();
  }
  function more() {
    hovering.current = false;
    setActive(visible); setCount(count + HISTORY_PICKER_PAGE); input.current?.focus();
  }

  return <div className="vh-variable-picker" ref={root} onBlur={event => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={event => {
    if (open && event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); input.current?.focus(); setOpen(false);
    }
  }}>
    <div className="vh-section-title"><span>查询变量 · {selected.size} / {MAX_HISTORY_VARIABLES}</span><span className="vh-flex"/>
      <button type="button" className="vh-btn small" aria-haspopup="listbox" aria-expanded={open}
        onMouseDown={event => event.preventDefault()} onClick={() => {
          if (document.activeElement === input.current) show();
          else input.current?.focus();
          input.current?.select();
        }}>浏览选取…</button>
    </div>
    <div className="vh-input-row vh-variable-search" ref={anchor}>
      <input ref={input} role="combobox" aria-label="搜索遥测变量" aria-autocomplete="list" aria-expanded={open}
        aria-controls={open ? id : undefined} aria-activedescendant={open && cursor >= 0 ? id + '-' + cursor : undefined}
        value={query} placeholder="搜索遥测 ID / 名称 / 变量名"
        onFocus={show} onClick={show} onDoubleClick={event => event.currentTarget.select()}
        onChange={event => {
          hovering.current = false;
          controller.patch({ variableQuery: event.target.value });
          setOpen(true); setCount(HISTORY_PICKER_PAGE); setActive(0);
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          const key = event.key;
          if (key === 'ArrowDown' || key === 'ArrowUp') {
            event.preventDefault();
            hovering.current = false;
            if (!open) { show(); return; }
            if (key === 'ArrowDown' && cursor === visible - 1 && visible < matches.length) more();
            else setActive(Math.max(0, Math.min(visible - 1, cursor + (key === 'ArrowUp' ? -1 : 1))));
          } else if (key === 'Enter') {
            event.preventDefault();
            if (!open) show();
            else if (cursor >= 0 && !event.repeat) select(matches[cursor]!, event.ctrlKey || event.metaKey);
          }
        }}/>
      <button type="button" className="vh-btn small vh-search-clear" aria-label="清空搜索"
        onMouseDown={event => event.preventDefault()} onClick={clear}>清空</button>
    </div>
    {open && <div className="vh-variable-matches" style={position} onMouseDown={event => event.preventDefault()}>
      <div id={id} className="vh-variable-matches-list" ref={list} role="listbox" aria-label="匹配的遥测变量" aria-multiselectable="true">
        {matches.slice(0, visible).map((variable, index) => {
          const key = historyVariableKey(variable), checked = selected.has(key);
          const disabled = !checked && selected.size >= MAX_HISTORY_VARIABLES;
          const telemetryId = variable.telemetryId || variable.id;
          const packet = variable.packetName || variable.packetId;
          const subsystem = variable.subsystem || variable.group;
          const sourceId = variable.recordingId || variable.sourceId;
          const source = selectedSourceIds.length > 1 ? sourceNames.get(sourceId) || sourceId : '';
          const detail = [...new Set([packet, subsystem, variable.variableName || variable.sourceSymbol, source].filter(Boolean))].join(' · ');
          const label = [telemetryId, variable.name, detail].filter(Boolean).join(' ');
          return <div key={key} role="option" id={id + '-' + index} aria-selected={checked} aria-disabled={disabled}
            className={'vh-variable-row' + (cursor === index ? ' is-active' : '') + (checked ? ' is-selected' : '')}
            title={[telemetryId, variable.name, packet && '分包 ' + packet, subsystem && '分系统 ' + subsystem,
              variable.variableName || variable.sourceSymbol, source].filter(Boolean).join('\n')}
            onMouseMove={() => { if (cursor !== index) { hovering.current = true; setActive(index); } }}
            onClick={event => { if (!(event.target instanceof HTMLInputElement)) select(variable, event.ctrlKey || event.metaKey); }}
            onDoubleClick={() => select(variable)}>
            <input type="checkbox" tabIndex={-1} aria-label={label} disabled={disabled} checked={checked}
              onChange={() => select(variable, true)}/>
            <span className="vh-variable-main">
              <strong><code>{telemetryId}</code>{variable.name && variable.name !== telemetryId && ' — ' + variable.name}
                {variable.unit && ' (' + variable.unit + ')'}</strong>
              {detail && <small>{detail}</small>}
            </span>
          </div>;
        })}
      </div>
      {!visible && <div className="vh-empty" role="status">
        <strong>{loading ? '正在读取参数目录…' : variables.length ? '没有匹配的遥测' : '请先加载遥测协议或选择录制目录'}</strong>
        {!loading && !variables.length && <button type="button" className="vh-btn small"
          onClick={() => void controller.loadVariables(selectedSourceIds)}>刷新参数目录</button>}
      </div>}
      {visible > 0 && <div className="vh-variable-matches-footer">
        <span>显示 {visible} / {matches.length} 项 · 已选 {selected.size}</span>
        {visible < matches.length && <button type="button" className="vh-btn small" onClick={more}>显示更多</button>}
        <button type="button" className="vh-btn small" onClick={clear}>完成</button>
      </div>}
    </div>}
  </div>;
}
