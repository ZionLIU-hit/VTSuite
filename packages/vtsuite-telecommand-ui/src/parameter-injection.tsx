import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TcState, TelecommandController } from './controller.js';
import { Frame } from './modal-frame.js';
import { compileInjection, injectionName, resolveInitial, type TableInfo, type TableReview, type ParameterDefinition, type ParameterItem } from './parameter-table.js';
import styles from './parameter-injection.css';

const replaced = 'vtsuite:parameter-table-replaced';
interface TableProps { controller: TelecommandController; modelId: string }
interface Page { info: TableInfo | null; rows: ParameterDefinition[]; total: number }
const blank: Page = { info: null, rows: [], total: 0 };
function useTable({ controller, modelId }: TableProps, refresh = 0) {
  const [query, setQuery] = useState(''), [offset, setOffset] = useState(0);
  const [page, setPage] = useState<Page>(blank), [error, setError] = useState(''), [pending, setPending] = useState(true);
  useEffect(() => {
    const abort = new AbortController();
    setPending(true);
    const timer = window.setTimeout(() => {
      controller.request('parameter_table', { action: 'search', query, offset }, modelId, abort.signal).then(result => {
        if (abort.signal.aborted) return;
        setPage({ info: result.info, rows: result.rows, total: result.total });
        setError('');
      }, reason => {
        if (!abort.signal.aborted) { setPage(blank); setError(reason.message); }
      }).finally(() => { if (!abort.signal.aborted) setPending(false); });
    }, query ? 130 : 0);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [controller, modelId, query, offset, refresh]);
  return { ...page, error, pending, query, offset, search: (text: string) => { setOffset(0); setQuery(text); }, setOffset };
}
function ParameterList({ table, add, selected = [], disabled = false }: {
  table: ReturnType<typeof useTable>; add?(field: ParameterDefinition): void; selected?: ParameterItem[]; disabled?: boolean;
}) {
  return <>
    <div className="vtc-pt-bar">
      <input type="search" placeholder="搜索名称、编码、变量符号或分组" aria-label="搜索参数总表"
        value={table.query} onChange={e => table.search(e.target.value)}/>
      <span>{table.total ? (table.offset + 1) + '–' + (table.offset + table.rows.length) + ' / ' + table.total : '0 项'}</span>
      {table.total > 60 && <>
        <button disabled={table.pending || table.offset === 0} onClick={() => table.setOffset(table.offset - 60)}>上一页</button>
        <button disabled={table.pending || table.offset + 60 >= table.total} onClick={() => table.setOffset(table.offset + 60)}>下一页</button>
      </>}
    </div>
    <div className="vtc-pt-scroll" key={table.offset + ':' + table.query}>
      <table><thead><tr><th>编码</th><th>参数名称</th><th>变量符号</th><th>类型</th><th>分组</th>{add && <th/>}</tr></thead>
        <tbody>{table.rows.map(field => {
          const present = selected.some(item => item.field.row === field.row);
          const blocked = present || table.pending || disabled;
          return <tr key={field.row} title={[field.variable, field.description, '第 ' + field.row + ' 行'].filter(Boolean).join(' · ')}
            onDoubleClick={() => { if (!blocked) add?.(field); }}>
            <td><code>{field.code}</code></td><td>{field.name}</td><td>{field.symbol || field.variable || '—'}</td>
            <td>{field.type}{field.little && ' LE'}</td><td>{field.group || '—'}</td>
            {add && <td><button disabled={blocked} onClick={() => add(field)}>{present ? '已选' : '加入'}</button></td>}
          </tr>;
        })}</tbody></table>
      {!table.rows.length && <p>{table.pending ? '读取中…' : '未找到匹配的参数'}</p>}
    </div>
  </>;
}

export function ParameterTableManager({ controller, modelId, onClose }: TableProps & { onClose(): void }) {
  const table = useTable({ controller, modelId });
  const [review, setReview] = useState<TableReview>(), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const close = () => {
    if (busy) return;
    if (review) void controller.request('parameter_table', { action: 'cancel', token: review.token }, modelId).catch(() => {});
    onClose();
  };
  const run = async (action: 'pick' | 'review' | 'commit', sheet = review?.sheet) => {
    setBusy(true); setError('');
    try {
      const result = await controller.request('parameter_table', { action, sheet: sheet ?? '', token: review?.token ?? '', revision: table.info?.revision ?? '' }, modelId);
      if (result.cancelled) return;
      if (result.review) setReview(result.review);
      else {
        window.dispatchEvent(new CustomEvent(replaced, { detail: modelId }));
        if (controller.getSnapshot().modelId === modelId) onClose();
      }
    } catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  };
  return <Frame title="参数总表" wide controller={controller} onClose={close} footer={<>
    <button disabled={busy} onClick={close}>{review ? '取消' : '关闭'}</button>
    <button disabled={busy || table.pending || !!table.error} className={review ? '' : 'vtc-primary'} onClick={() => void run('pick')}>
      {busy ? '处理中…' : review ? '重新选择' : table.info ? '加载新版 XLSX' : '选择 XLSX'}
    </button>
    {review && <button className="vtc-primary" disabled={busy || !!review.issue || !review.count} onClick={() => void run('commit')}>
      {table.info ? '确认替换' : '确认导入'}
    </button>}
  </>}>
    <style>{styles}</style>
    <section className="vtc-pt">
      {table.info ? <p>当前总表　{table.info.filename} · {table.info.sheet} · {table.info.count} 项</p>
        : !table.pending && !table.error && <p>请选择包含参数名称、参数编码、参数类型的 XLSX 表格。导入后可离线使用。</p>}
      {review ? <>
        <div className="vtc-pt-bar"><strong>{review.filename}</strong>
          <select aria-label="工作表" disabled={busy} value={review.sheet} onChange={e => void run('review', e.target.value)}>
            {review.sheets.map(sheet => <option key={sheet}>{sheet}</option>)}
          </select>
          <span>{review.count} 项</span>
        </div>
        {review.issue ? <p className="vtc-form-error" role="alert">{review.issue}</p> : <>
          <div className="vtc-pt-scroll"><table><thead><tr><th>编码</th><th>名称</th><th>变量符号</th><th>类型</th><th>初始值</th></tr></thead>
            <tbody>{review.sample.map(field => <tr key={field.row}><td>{field.code}</td><td>{field.name}</td><td>{field.symbol || field.variable}</td><td>{field.type}{field.little && ' LE'}</td><td>{field.initial}</td></tr>)}</tbody>
          </table></div>
          {table.info && <p>替换后将清空当前注入项，需重新选取参数并预览。</p>}
        </>}
      </> : table.info && <ParameterList table={table}/>}
      {(error || table.error) && <p role="alert" className="vtc-form-error">{error || table.error}</p>}
    </section>
  </Frame>;
}

export function ParameterInjection(props: { controller: TelecommandController; state: TcState }) {
  const { state } = props;
  return <InjectionSession key={JSON.stringify([state.modelId, state.protocol?.resourceId, state.commandId])} {...props}/>;
}

function InjectionSession({ controller, state }: { controller: TelecommandController; state: TcState }) {
  const { modelId } = state;
  const [refresh, setRefresh] = useState(0);
  const table = useTable({ controller, modelId }, refresh);
  const stored = state.values[injectionName];
  const [selection, setSelection] = useState<{ revision: string; items: ParameterItem[]; restoreHash?: string }>(() => {
    const snapshot = state.specialSnapshot;
    return snapshot?.items && stored && compileInjection(snapshot.items).hex === stored
      ? { revision: snapshot.revision, items: snapshot.items, restoreHash: snapshot.restoreHash } : { revision: '', items: [] };
  });
  const revision = table.info?.revision ?? '';
  const restoring = !!selection.items.length && !!selection.restoreHash && selection.revision !== revision;
  const waiting = !table.info && table.pending && !!selection.items.length;
  const items = restoring || waiting || selection.revision === revision ? selection.items : [];
  const encoded = useMemo(() => compileInjection(items), [items]);
  const setItems = (items: ParameterItem[]) => setSelection(restoring && items.length ? { ...selection, items } : { revision, items });
  const hadInput = useRef(false);
  useLayoutEffect(() => {
    // Never replay a raw payload restored by the recent-values store after a model/command switch.
    if (controller.getSnapshot().modelId !== modelId || controller.getSnapshot().commandId !== state.commandId) return;
    const cleared = hadInput.current && stored === undefined;
    hadInput.current = stored !== undefined;
    if (cleared && items.length) {
      setSelection({ revision, items: [] });
      return;
    }
    if (waiting) return;
    const snapshot = controller.getSnapshot().specialSnapshot;
    if (encoded.hex && snapshot?.items !== items) {
      controller.patch({ specialSnapshot: { revision: selection.revision, items, ...(restoring ? { restoreHash: selection.restoreHash } : {}) } });
    } else if (!encoded.hex && snapshot) controller.patch({ specialSnapshot: undefined });
    if (stored !== encoded.hex && (items.length || stored !== undefined)) controller.setValue(injectionName, encoded.hex);
  }, [controller, encoded.hex, stored, modelId, state.commandId, items, revision, waiting, restoring, selection]);
  useEffect(() => {
    const reset = (e: Event) => {
      if ((e as CustomEvent).detail !== modelId) return;
      setSelection({ revision: '', items: [] });
      table.search('');
      setRefresh(n => n + 1);
    };
    window.addEventListener(replaced, reset);
    return () => window.removeEventListener(replaced, reset);
  }, [modelId]);
  const move = (index: number, delta: number) => {
    const next = items.slice();
    next.splice(index + delta, 0, next.splice(index, 1)[0]);
    setItems(next);
  };
  const disabled = !!state.busy || !!state.modal;
  return <section className="vtc-pt" aria-label="参数注入">
    <style>{styles}</style>
    <div className="vtc-pt-bar">
      <strong>参数总表</strong><span>{table.info ? table.info.filename + ' · ' + table.info.sheet : table.pending ? '读取中…' : '未加载'}</span>
      <button disabled={disabled} onClick={() => controller.patch({ modal: { kind: 'parameter-table' } })}>{table.info ? '管理总表' : '加载 XLSX'}</button>
    </div>
    {table.error && <p className="vtc-form-error" role="alert">{table.error}</p>}
    {restoring && !waiting && <p role="status">正在编辑生成快照。当前参数总表版本不同，清空后可改用当前总表。</p>}
    {(table.info || restoring) && <>
      {!restoring && <ParameterList table={table} selected={items} disabled={disabled}
        add={field => setItems([...items, { field, value: resolveInitial(field) }])}/>}
      <div className="vtc-pt-bar"><strong>本次注入 · {items.length} 项</strong>
        {items.length > 0 && <button disabled={disabled} onClick={() => setItems([])}>清空</button>}
      </div>
      {items.length > 0 && <div className="vtc-pt-scroll"><table>
        <thead><tr><th>编码</th><th>名称 / 变量符号</th><th>本次值</th><th>编码及数值 HEX</th><th>顺序</th></tr></thead>
        <tbody>{items.map(({ field, value }, index) => {
          const update = (text: string) => setItems(items.map((item, i) => i === index ? { field, value: text } : item));
          const output = encoded.parts[index];
          return <tr key={field.row}>
            <td><code>{field.code}</code></td><td title={field.description}>{field.name}<small>{field.symbol || field.variable} · {field.type} {field.little ? 'LE' : 'BE'}</small></td>
            <td>{field.options.length ? <select aria-label={field.name + ' 本次值'} disabled={disabled} value={value} onChange={e => update(e.target.value)}>
              <option value="">请选择</option>
              {field.options.map((option, i) => <option key={i} value={option.value}>{option.label} ({option.value})</option>)}
            </select> : <input aria-label={field.name + ' 本次值'} disabled={disabled} value={value} onChange={e => update(e.target.value)}/>} {field.unit}</td>
            <td>{output.error ? <span className="vtc-form-error">{output.error}</span> : <code>{output.hex}</code>}</td>
            <td><button disabled={disabled || !index} aria-label={'上移 ' + field.name} onClick={() => move(index, -1)}>↑</button>
              <button disabled={disabled || index === items.length - 1} aria-label={'下移 ' + field.name} onClick={() => move(index, 1)}>↓</button>
              <button disabled={disabled} onClick={() => setItems(items.filter((_, i) => i !== index))}>移除</button></td>
          </tr>;
        })}</tbody>
      </table></div>}
    </>}
  </section>;
}
