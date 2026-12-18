import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import { TableHead } from './catalog-head.js';
import React, { useEffect, useRef, useState } from 'react';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import { filterCompositionSources, type CompositionProps, type CompositionSlot } from './composition.js';
import { createComposition, currentSlot, editComposition, fieldError, type CompositionEdit } from './composition-editor.js';

type Modal =
  | { type: 'source'; bin: boolean; choices: CompositionSlot[] }
  | { type: 'review'; slots: CompositionSlot[]; preview: Awaited<ReturnType<CompositionProps['preview']>> }
  | { type: 'discard' };
const pad = (n: number) => String(n).padStart(2, '0');
function describe(slots: CompositionSlot[]) {
  const reserved = slots.filter(s => s.kind === '预留').length;
  return [slots.length + ' 个位置', reserved ? reserved + ' 个预留' : '', (slots.length * 276).toLocaleString('en-US') + ' B'].filter(Boolean).join(' · ');
}

// Native modal focus trapping also prevents an edit or a reorder between the
// preview and the corresponding save. The host rechecks the preview hash.
function Sheet({ title, close, busy, children }: { title: string; close(): void; busy: boolean; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    el.querySelector<HTMLInputElement>('input')?.focus();
    return () => el.close();
  }, []);
  return <dialog className="vtc-compose-sheet" ref={ref} aria-label={title}
    onKeyDown={event => event.stopPropagation()} onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <header><strong>{title}</strong><button type="button" disabled={busy} aria-label="关闭对话框" onClick={close}>×</button></header>
    {children}
  </dialog>;
}

function SourcePicker({ bin, choices, close, accept }: {
  bin: boolean; choices: CompositionSlot[]; close(): void; accept(value: CompositionSlot): void;
}) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const highlight = useSearchHighlight(query);
  const rows = React.useMemo(() => filterCompositionSources(choices, query), [choices, query]);
  const item = rows[selected];
  return <Sheet title={bin ? '选择兼容的单场景 BIN' : '选择已有场景'} close={close} busy={false}>
    <div className="vtc-compose-inputs">
      <input type="search" value={query} placeholder="搜索名称、原指令编号或场景编号" aria-label="搜索场景来源"
        onChange={e => { setQuery(e.target.value); setSelected(0); }}/>
      <ClearSearch value={query} onClear={() => { setQuery(''); setSelected(0); }} />
    </div>
    <div className="vtc-compose-choices">
      {rows.map((s, i) => <button type="button" key={i} aria-pressed={i === selected} onClick={() => setSelected(i)}
        onDoubleClick={() => accept(s)} title={s.sources?.map(v => v.name + ' · ' + v.commandId).join('\n') || s.name}>
        <span>{highlight(s.name)}</span><small>编号 {highlight(s.values[0])}{(s.sources?.length ?? 0) > 1 ? ' · ' + s.sources!.length + ' 个来源' : ''}</small></button>)}
      {!rows.length && <p>{choices.length ? '无匹配场景' : bin ? '未找到包含兼容参数快照的单场景 BIN。' : '当前协议库没有兼容的场景。'}</p>}
    </div>
    <footer><small>在选中位置后插入副本</small><button type="button" onClick={close}>取消</button>
      <button type="button" className="vtc-primary" disabled={!item} onClick={() => accept(item)}>添加</button></footer>
  </Sheet>;
}

export function CompositionPanel(props: CompositionProps) {
  const [base] = useState(() => createComposition(props.initial));
  const [draft, setDraft] = useState(() => props.restored ?? base);
  const { items, combo, position, single } = draft;
  const selected = currentSlot(draft), reserved = selected.kind === '预留';
  const history = useRef<typeof draft[]>([]);
  const typing = useRef<string>();
  const drag = useRef<number>();
  const [over, setOver] = useState(-1);
  const [query, setQuery] = useState('');
  const [modal, setModal] = useState<Modal>();
  const [filename, setFilename] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const list = useRef<HTMLDivElement>(null), editor = useRef<HTMLDivElement>(null);
  const lastSaved = useRef({ items: base.items, single: base.single });
  function dirty(next: typeof draft) {
    return JSON.stringify([next.items, next.single]) !== JSON.stringify([lastSaved.current.items, lastSaved.current.single]);
  }
  function update(next: typeof draft) {
    setDraft(next);
    props.remember?.(dirty(next) ? next : undefined);
  }
  function discard() {
    props.remember?.(undefined);
    props.close();
  }
  const highlight = useSearchHighlight(query);
  const matcher = createSearchMatcher(query);
  const visible = props.fields.map((field, i) => ({ field, i })).filter(({ field, i }) => matcher([i + 1, field.name, field.unit, field.type]));
  const full = items.length >= props.maxSlots;
  const saving = !!busy;
  const active = combo ? items : [single];
  const clear = () => { setError(''); setNotice(''); };
  const closeModal = () => { setModal(undefined); setError(''); };

  useEffect(() => {
    if (combo) list.current?.children[position]?.scrollIntoView({ block: 'nearest' });
    if (editor.current) editor.current.scrollTop = 0;
  }, [combo, position, items.length]);

  function edit(change: CompositionEdit, group?: string) {
    const next = editComposition(draft, change, props.maxSlots);
    if (next === draft) return;
    if (!group || typing.current !== group) {
      history.current.push(draft);
      if (history.current.length > 50) history.current.shift();
    }
    typing.current = group;
    if (change.type !== 'value' && change.type !== 'name') setQuery('');
    update(next);
    clear();
  }
  function undo() {
    const previous = history.current.pop();
    if (previous) {
      typing.current = undefined;
      update(previous);
      setQuery('');
      clear();
    }
  }
  function newSlot() {
    let n = 1;
    const used = new Set(items.filter(i => i.kind !== '预留').map(i => Number(i.values[0])));
    while (used.has(n)) n++;
    edit({ type: 'insert', value: { name: '场景 ' + pad(n), kind: '参数',
      values: props.fields.map((f, i) => i === 0 ? String(n) : String(f.options[0]?.value ?? '0')) } });
  }
  async function act(message: string, run: () => Promise<void>) {
    clear();
    setBusy(message);
    try { await run(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(''); }
  }
  function review() {
    clear();
    if (active.every(s => s.kind === '预留')) return setError('请至少添加一个有效场景。');
    for (const [n, s] of active.entries()) {
      if (s.kind === '预留') continue;
      const index = props.fields.findIndex((f, i) => fieldError(f, s.values[i]));
      if (index >= 0) {
        setDraft({ ...draft, position: combo ? n : position });
        setQuery('');
        setError('位置 ' + (n + 1) + ' · ' + props.fields[index].name + '，' + fieldError(props.fields[index], s.values[index]));
        requestAnimationFrame(() => editor.current?.querySelector<HTMLElement>('[aria-invalid=true]')?.focus());
        return;
      }
    }
    void act('预览中…', async () => {
      const preview = await props.preview(active);
      setFilename((combo ? props.name + '_组合' : single.name).replace(/[\\/:*?"<>|]/g, '_').slice(0, 116));
      setModal({ type: 'review', slots: active, preview });
    });
  }
  function save() {
    if (modal?.type !== 'review' || busy) return;
    const { slots, preview } = modal;
    void act('保存中…', async () => {
      const saved = await props.save(slots, filename.trim(), preview.payloadHash);
      lastSaved.current = { ...lastSaved.current, ...(combo ? { items } : { single }) };
      props.remember?.(dirty(draft) ? draft : undefined);
      setNotice('已保存 ' + saved.name);
      closeModal();
    });
  }
  function leave() {
    if (dirty(draft)) setModal({ type: 'discard' });
    else props.close();
  }
  const invalidName = !filename.trim() || /[\\/:*?"<>|]/.test(filename) || /[. ]$/.test(filename)
    || filename.length > (/\.bin$/i.test(filename) ? 120 : 116);
  return <section className="vtc-compose" aria-label="动力学场景组合生成" aria-busy={saving}>
    <fieldset className="vtc-compose-main" disabled={saving} data-combo={combo}>
      <div className="vtc-compose-editor">
        <div className="vtc-compose-bar">
          <button type="button" className="vtc-compose-link" onClick={leave}>‹ 返回</button>
          <strong title={props.name}>{props.name}</strong><small>38 项 / 场景</small>
          <div className="vtc-compose-switch">
            <button type="button" aria-pressed={!combo} onClick={() => combo && edit({ type: 'mode', combo: false })}>单条</button>
            <button type="button" aria-pressed={combo} onClick={() => !combo && edit({ type: 'mode', combo: true })}>组合</button>
          </div>
        </div>
        <div className="vtc-compose-inputs">
          <label>名称<input value={selected.name} maxLength={116} disabled={reserved} onBlur={() => { typing.current = undefined; }}
            onChange={e => edit({ type: 'name', value: e.target.value }, 'name')}/></label>
          <input type="search" value={query} disabled={reserved} onChange={e => setQuery(e.target.value)}
            placeholder="搜索参数名称或序号" aria-label="搜索场景参数" />
          {!reserved && <ClearSearch value={query} onClear={() => setQuery('')} />}
        </div>
        {selected.kind === 'BIN' && <small>正在编辑 BIN 的参数副本，原文件保持不变。</small>}
        <div ref={editor} className="vtc-compose-scroll">
          {reserved ? <p>保留此位置的 276 B，不前移后面的场景。</p> :
            <table><TableHead name="composition" titles={['序号','参数名称','参数值','类型']} bases={[52,190,175,80]} grow={[0,2,2,0]} minimum={[42,103,102,65]}/>
              <tbody>{visible.map(({ field, i }) => {
                const value = selected.values[i], problem = fieldError(field, value);
                const attrs = { 'aria-label': field.name, 'aria-invalid': !!problem, value,
                  title: problem || field.remark, onBlur: () => { typing.current = undefined; },
                  onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
                    edit({ type: 'value', index: i, value: e.target.value }, field.options.length ? undefined : String(i)) };
                return <tr key={i}><td>{highlight(String(i + 1))}</td><td title={field.remark}>{highlight(field.name)}
                  {field.unit && field.unit !== '无' && <small> {highlight(field.unit)}</small>}</td>
                  <td>{field.options.length ? <select {...attrs}>
                    {problem && <option disabled value={value}>{value || '请选择'}</option>}
                    {field.options.map(o => <option value={o.value} key={o.value}>{o.label} ({o.value})</option>)}
                  </select> : <input {...attrs} spellCheck={false}/>}</td><td>{highlight(field.type)}</td></tr>;
              })}{!visible.length && <tr><td colSpan={4}>无匹配参数</td></tr>}</tbody>
            </table>}
        </div>
      </div>
      {combo && <aside>
        <div className="vtc-compose-bar"><strong>组合顺序</strong><small>{items.length} 项</small>
          <button type="button" className="vtc-compose-link" disabled={full} onClick={() => void act('读取 BIN…', async () =>
            setModal({ type: 'source', bin: true, choices: await props.loadBins() }))}>从 BIN 添加</button>
        </div>
        <div ref={list} className="vtc-compose-list" role="group" aria-label="组合顺序">
          {items.map((slot, i) => <button type="button" key={i} draggable={!saving} title={slot.name}
            aria-pressed={position === i} data-over={over === i} onClick={() => {
              typing.current = undefined;
              setDraft({ ...draft, position: i }); setQuery(''); clear();
            }}
            onDragStart={e => { drag.current = i; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(i)); }}
            onDragOver={e => { if (drag.current !== undefined) { e.preventDefault(); setOver(i); } }}
            onDrop={e => {
              e.preventDefault();
              if (drag.current !== undefined) edit({ type: 'move', from: drag.current, to: i });
              drag.current = undefined; setOver(-1);
            }}
            onDragEnd={() => { drag.current = undefined; setOver(-1); }}>
            <span aria-hidden="true">⠿</span><small>{pad(i + 1)}</small><span>{slot.name || '未命名'}</span>
            <small>{slot.kind === '预留' ? '预留' : (slot.kind === 'BIN' ? 'BIN · ' : '编号 ') + slot.values[0]}</small>
          </button>)}
        </div>
        <div className="vtc-compose-actions">
          <button type="button" disabled={full} onClick={newSlot}>＋ 新建</button>
          <button type="button" disabled={full} onClick={() => setModal({ type: 'source', bin: false, choices: props.presets })}>从预设添加</button>
          <button type="button" disabled={full} onClick={() => edit({ type: 'copy' })}>复制</button>
          <button type="button" disabled={full} onClick={() => edit({ type: 'insert', value: { name: '预留位置', kind: '预留', values: [] } })}>留空位</button>
        </div>
        <div className="vtc-compose-actions">
          <button type="button" disabled={position === 0} onClick={() => edit({ type: 'move', from: position, to: position - 1 })}>上移</button>
          <button type="button" disabled={position === items.length - 1} onClick={() => edit({ type: 'move', from: position, to: position + 1 })}>下移</button>
          <button type="button" disabled={items.length === 1} onClick={() => edit({ type: 'remove' })}>移除</button>
          <button type="button" disabled={!history.current.length} onClick={undo}>撤销</button>
        </div>
      </aside>}
    </fieldset>
    <footer>
      <strong>{combo ? describe(items) : '单场景 · 276 B'}</strong>
      {!modal && error ? <small role="alert">{error}</small> :
        <small role="status">{busy || notice || (full ? '已达 ' + props.maxSlots + ' 个位置' :
          combo ? '选中一行编辑，拖动排序' : '当前组合有 ' + items.length + ' 项')}</small>}
      {!combo && <><button type="button" disabled={saving || !history.current.length} onClick={undo}>撤销</button>
        <button type="button" disabled={saving || full} onClick={() => edit({ type: 'join' })}>加入组合</button></>}
      <button type="button" className="vtc-primary" disabled={saving} onClick={review}>{combo ? '保存组合 BIN' : '保存 BIN'}</button>
    </footer>
    {modal?.type === 'source' && <SourcePicker bin={modal.bin} choices={modal.choices} close={closeModal}
      accept={value => { edit({ type: 'insert', value }); closeModal(); }}/>}
    {modal?.type === 'discard' && <Sheet title="返回指令生成" busy={false} close={closeModal}>
      <p>仍有未保存的场景草稿。返回后将丢弃这些修改。</p>
      <footer><button type="button" onClick={closeModal}>继续编辑</button><button type="button" onClick={discard}>丢弃并返回</button></footer>
    </Sheet>}
    {modal?.type === 'review' && <Sheet title="生成预览" close={closeModal} busy={saving}>
      <p>{describe(modal.slots)}，输出 1 个 BIN。</p>
      <label>文件名<input value={filename} maxLength={120} aria-invalid={invalidName}
        onChange={e => { setFilename(e.target.value); setError(''); }} disabled={saving}/></label>
      <small>独立指令 / 当天目录　·　源包 HEX {modal.preview.totalBytes} B</small>
      <pre>{modal.preview.hex}</pre>
      {(error || invalidName) && <small role="alert">{error || '请检查文件名，含扩展名最多 120 字符，不含路径。'}</small>}
      <footer><button type="button" disabled={saving} onClick={closeModal}>取消</button>
        <button type="button" className="vtc-primary" disabled={saving || invalidName} onClick={save}>{busy || '确认保存'}</button></footer>
    </Sheet>}
  </section>;
}
