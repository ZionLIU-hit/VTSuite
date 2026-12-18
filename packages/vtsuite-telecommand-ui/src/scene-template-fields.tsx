import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import { TableHead } from './catalog-head.js';
import React, { useMemo, useState } from 'react';
import type { TcState, TelecommandController } from './controller.js';
import { controlInitial } from './control-parameters.js';
import { parseComposition } from './composition.js';
import { sceneFieldIndices } from './scene-template.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';

export function SceneTemplateFields({ state, controller }: {
  state: TcState; controller: TelecommandController;
}) {
  const definition = state.definition!;
  const parsed = useMemo(() => parseComposition(definition), [definition]);
  const [active, setActive] = useState(0);
  const [query, setQuery] = useState('');
  const highlight = useSearchHighlight(query);
  if (!parsed) return <div role="alert">场景结构有变化，请重新打开协议库。</div>;
  const blocks = sceneFieldIndices(definition.parameters);
  const current = blocks[active] ?? blocks[0];
  const match = createSearchMatcher(query);
  const field = (index: number) => state.edits[index] ?? definition.parameters[index];
  const rows = current.map((index, column) => {
    const base = blocks[0][column], shared = field(base), item = field(index);
    const initial = controlInitial(item);
    const options: { label: string; value: string | number }[] = item.input_options ?? [];
    return { index, base, shared, initial, options, item, column };
  }).filter(({ shared, column }) => match([shared.name, shared.unit, shared.remark, column + 1]));
  let editable = 0;
  return <div className="vtc-original-editor-table-shell">
    <div className="vtc-original-editor-table-tools vtc-scene-template-tools">
      <strong>场景模板 · 38 项</strong>
      <select value={active} aria-label="查看场景初值" onChange={e => setActive(Number(e.target.value))}>
        {parsed.initial.map((slot, i) => {
          if (slot.kind === '预留') return <option key={i} disabled value={'empty-' + i}>位置 {i + 1} · 预留</option>;
          const block = editable++;
          return <option key={i} value={block}>位置 {i + 1} · 场景 {controlInitial(field(blocks[block][0]))}</option>;
        })}
      </select>
      <small>{parsed.initial.length} 个位置 · 每个 276 B</small>
      <input type="search" aria-label="搜索场景字段" placeholder="搜索字段、单位或备注" value={query} onChange={e => setQuery(e.target.value)}/>
      <ClearSearch value={query} onClear={() => setQuery('')} />
    </div>
    <div className="vtc-original-editor-table-scroll">
      <table className="vtc-original-editor-table vtc-scene-template-table">
        <TableHead name="scene-template" titles={['序号','模板字段','类型 · 小端','当前场景初值','单位','备注']}
          bases={[55,210,95,205,90,165]} minimum={[48,135,85,140,66,94]} grow={[0,2,0,2,0,2]}/>
        <tbody>{rows.map(({ index, base, shared, initial, options, item, column }) => {
          const set = (value: string) => controller.editField(index, item.default_value != null ? { default_value: value }
            : item.metadata?.xlsx_initial_value != null ? { metadata: { ...item.metadata, xlsx_initial_value: value } }
            : { output_value: value });
          return <tr key={index} data-field-index={index}>
            <td>{highlight(String(column + 1))}</td><td title={shared.name}>{highlight(shared.name)}</td><td>{shared.input_type}</td>
            <td>{options.length ?
              <select aria-label={shared.name + ' 初值'} value={String(initial)} disabled={!!state.busy} onChange={e => set(e.target.value)}>
                {!options.some(o => String(o.value) === String(initial)) && <option disabled value={String(initial)}>未知值 {initial}</option>}
                {options.map(o => <option key={o.value} value={String(o.value)}>{o.label}（{o.value}）</option>)}
              </select> :
              <input aria-label={shared.name + ' 初值'} value={String(initial)} disabled={!!state.busy} onChange={e => set(e.target.value)}/>}</td>
            <td><input aria-label={shared.name + ' 模板单位'} value={shared.unit ?? ''} disabled={!!state.busy}
              onChange={e => controller.editField(base, {unit: e.target.value})}/></td>
            <td><input aria-label={shared.name + ' 模板备注'} value={shared.remark ?? ''} disabled={!!state.busy}
              onChange={e => controller.editField(base, {remark: e.target.value})}/></td>
          </tr>;
        })}</tbody>
      </table>
      {!rows.length && <div className="vtc-original-editor-empty">未找到匹配的模板字段。</div>}
    </div>
  </div>;
}
