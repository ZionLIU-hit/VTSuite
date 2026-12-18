import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import { CatalogHead } from './catalog-head.js';
import { commandDragProps } from '../../vtsuite-library-ui/src/command-drag.js';
import React, { useMemo, useState } from 'react';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import { displayCommandCode } from './bin-identity.js';
import { controlInitial } from './control-parameters.js';
import type { TcState, TelecommandController } from './controller.js';

type Definition = Record<string, any>;

// List the original preset, not a user's last unsaved edits to the generation form.
export function presetRow(command: Definition) {
  const id: string = command.command_id;
  const node: string = command.metadata?.sunwise_control?.node ?? '';
  const code = displayCommandCode(id, node);
  const fields: Definition[] = (command.parameters ?? []).filter((f: Definition) => f.input_mode !== 'fixed');
  const values = fields.map(f => f.name + ' = ' + (controlInitial(f) ?? '—'));
  const aliases = command.metadata?.sunwise_aliases;
  const search = [
    id, code, displayCommandCode(id, node, false), node, command.name, command.category, command.description,
    ...(Array.isArray(aliases) ? aliases.flatMap(a => [a?.name, a?.category]) : []),
    ...values,
  ];
  return {
    id, name: command.name as string, category: command.category as string | undefined, node, code, search,
    summary: values.length > 1 ? values.length + ' 个参数' : values[0] ?? '—',
    detail: [...values.slice(0, 5), ...(values.length > 5 ? ['共 ' + values.length + ' 个参数'] : [])].join('\n'),
  };
}

export function PresetCatalog({ controller, state, commands }: {
  controller: TelecommandController; state: TcState; commands: Definition[];
}) {
  const [query, setQuery] = useState('');
  const [selected, select] = useState(state.commandId);
  const rows = useMemo(() => commands.map(presetRow), [commands]);
  const highlight = useSearchHighlight(query);
  const visible = useMemo(() => {
    const matches = createSearchMatcher(query);
    return query.trim() ? rows.filter(row => matches(row.search)) : rows;
  }, [rows, query]);
  const active = visible.find(row => row.id === selected) ?? visible[0];
  const blocked = !!state.busy || !!state.modal;
  const open = (id: string) => {
    if (!blocked) void controller.openPreset(id);
  };
  return <section className="vtc-catalog vtc-preset-catalog" aria-label="预设指令">
    <header>
      <strong>预设指令</strong>
      <input type="search" value={query} aria-label="搜索预设指令" placeholder="搜索编号、名称、终端或参数"
        onChange={e => setQuery(e.target.value)}/>
      <ClearSearch value={query} label="清空预设搜索" onClear={() => setQuery('')}/>
      <small role="status">{query.trim() ? visible.length + ' / ' : ''}{rows.length} 条</small>
    </header>
    <div className="vtc-catalog-list">
      <table className="vtc-sized-table" aria-label="预设指令列表">
        <CatalogHead kind="preset"/>
        <tbody>{visible.map(row => <tr key={row.id} tabIndex={row === active ? 0 : -1}
          aria-selected={row.id === selected} onFocus={() => select(row.id)}
          onClick={event => event.currentTarget.focus({ preventScroll: true })}
          onDoubleClick={event => { if (event.button === 0) open(row.id); }}
          onKeyDown={event => {
            if (event.target !== event.currentTarget) return;
            if (event.key === 'Enter') {
              event.preventDefault();
              if (!event.repeat) open(row.id);
            } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
              event.preventDefault();
              const tr = event.currentTarget;
              const next = event.key === 'ArrowUp' ? tr.previousElementSibling : tr.nextElementSibling;
              if (next instanceof HTMLElement) next.focus();
            }
          }}>
          <td {...commandDragProps(!blocked && !state.externalChange && !state.dirty && !state.protocolDraft?.dirty && state.protocol?.resourceId
            ? { kind: 'command', modelId: state.modelId, resourceId: state.protocol.resourceId, commandId: row.id, name: row.name }
            : undefined)} title={[row.name, row.category, row.id].filter(Boolean).join('\n')}>{highlight(row.name)}
            <code className="vtc-preset-inline-id" title={row.id}>{highlight(row.code)}</code></td>
          <td className="vtc-preset-id" title={row.id}><code>{highlight(row.code)}</code></td>
          <td title={row.detail}>{highlight(row.summary)}<code className="vtc-preset-inline-node">{highlight(row.node)}</code></td>
          <td className="vtc-preset-node"><code>{highlight(row.node)}</code></td>
          <td onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}>
            <button type="button" className="vtc-preset-open" tabIndex={-1} disabled={blocked}
              aria-label={'打开预设 ' + row.name} onClick={e => { if (e.detail <= 1) open(row.id); }}>打开</button>
          </td>
        </tr>)}</tbody>
      </table>
      {!visible.length && <p>{rows.length ? '没有匹配的预设指令。' : '当前目录没有预设指令。'}</p>}
    </div>
  </section>;
}
