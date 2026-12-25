import { TableHead } from './catalog-head.js';
import { ParameterInjectionGrid } from './parameter-injection-grid.js';
import { ParameterList, useTable } from './special-tables.js';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TcState, TelecommandController } from './controller.js';
import { Frame } from './modal-frame.js';
import { compileInjection, injectionName, type TableReview, type ParameterItem } from './parameter-table.js';
import styles from './parameter-injection.css';

const replaced = 'vtsuite:parameter-table-replaced';
interface TableProps { controller: TelecommandController; modelId: string }
export function ParameterTableManager({ controller, modelId, onClose }: TableProps & { onClose(): void }) {
  const table = useTable({ controller, modelId });
  const [review, setReview] = useState<TableReview>(), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const close = () => {
    if (busy) return;
    if (review) void controller.request('parameter_table', { action: 'cancel', token: review.token }, modelId).catch(() => {});
    onClose();
  };
  const run = async (action: 'pick' | 'refresh' | 'open_source' | 'review' | 'commit', sheet = review?.sheet) => {
    setBusy(true); setError('');
    try {
      const result = await controller.request('parameter_table', {
        action, sheet: sheet ?? '', token: review?.token ?? '', revision: table.info?.revision ?? '',
        replaceCurrent: action === 'pick' || action === 'refresh',
      }, modelId);
      if (result.cancelled || result.opened) return;
      if (result.review) setReview(result.review);
      else {
        window.dispatchEvent(new CustomEvent(replaced, { detail: modelId }));
        if (controller.getSnapshot().modelId === modelId) {
          onClose();
          if (result.linked === false) controller.patch({ error: '已加载总表，但未能记住文件位置。下次更新请重新选择 XLSX。' });
        }
      }
    } catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  };
  return <Frame title="参数总表" wide controller={controller} onClose={close} footer={<>
    {!review && table.info && <div className="vtc-pt-source">
      <button disabled={busy || table.pending} onClick={() => void run('open_source')}>打开原文件</button>
      <button disabled={busy || table.pending} onClick={() => void run('refresh')}>从原文件更新</button>
    </div>}
    <button disabled={busy} onClick={close}>{review ? '取消' : '关闭'}</button>
    <button disabled={busy || table.pending || !!table.error} className={review ? '' : 'vtc-primary'} onClick={() => void run('pick')}>
      {busy ? '处理中…' : review ? '重新选择' : table.info ? '重新选择 XLSX' : '选择 XLSX'}
    </button>
    {review && <button className="vtc-primary" disabled={busy || !!review.issue || !review.count} onClick={() => void run('commit')}>
      {table.info ? '确认替换' : '确认导入'}
    </button>}
  </>}>
    <style>{styles}</style>
    <section className="vtc-pt">
      {table.info ? <p>当前总表　{table.info.filename} · {table.info.sheet} · {table.info.count} 项</p>
        : !table.pending && !table.error && <p>请选择包含参数名称、参数编码、参数类型的 XLSX 表格。导入后可离线使用。</p>}
      {!review && table.info && <p>校验通过后直接更新当前总表，仅保留最新一份。更新后需重新选取注入项。</p>}
      {review ? <>
        <div className="vtc-pt-bar"><strong>{review.filename}</strong>
          <select aria-label="工作表" disabled={busy} value={review.sheet} onChange={e => void run('review', e.target.value)}>
            {!review.sheet && <option value="" disabled>选择工作表</option>}
            {review.sheets.map(sheet => <option key={sheet}>{sheet}</option>)}
          </select>
          <span>{review.count} 项</span>
        </div>
        {review.issue ? <p className="vtc-form-error" role="alert">{review.issue}</p> : <>
          <div className="vtc-pt-scroll"><table><TableHead name="injection-review" titles={['编码','名称','变量符号','类型','初始值']} bases={[98,165,165,85,152]}/>
            <tbody>{review.sample.map(field => <tr key={field.row}><td>{field.code}</td><td>{field.name}</td><td>{field.symbol || field.variable}</td><td>{field.type}{field.little && ' LE'}</td><td>{field.initial}</td></tr>)}</tbody>
          </table></div>
          {table.info && <p>替换后将清空当前注入项，需重新选取参数并预览。</p>}
        </>}
      </> : table.info && <ParameterList table={table}/>}
      {(error || table.error) && <p role="alert" className="vtc-form-error">{error || table.error}</p>}
    </section>
  </Frame>;
}

export function ParameterInjection(props: {
  controller: TelecommandController;
  state: TcState;
  title?: string;
  headerExtra?: React.ReactNode;
}) {
  const { state } = props;
  return <InjectionSession key={JSON.stringify([state.modelId, state.protocol?.resourceId, state.commandId])} {...props}/>;
}

function InjectionSession({ controller, state, title, headerExtra }: {
  controller: TelecommandController;
  state: TcState;
  title?: string;
  headerExtra?: React.ReactNode;
}) {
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
  const disabled = !!state.busy || !!state.modal;
  return <section className="vtc-pt vtc-pt-injection" aria-label="参数注入">
    <style>{styles}</style>
    {table.error && <p className="vtc-form-error" role="alert">{table.error}</p>}
    {restoring && !waiting && <p role="status">正在编辑生成快照。当前参数总表版本不同，清空后可改用当前总表。</p>}
    <ParameterInjectionGrid key={revision} table={table} items={items} setItems={setItems} restoring={restoring}
      disabled={disabled || waiting} encoded={encoded} manage={() => controller.patch({ modal: { kind: 'parameter-table' } })}
      title={title} headerExtra={headerExtra}/>
  </section>;
}
