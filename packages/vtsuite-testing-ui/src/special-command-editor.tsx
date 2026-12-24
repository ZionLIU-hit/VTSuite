import React, { useCallback, useEffect, useState } from 'react';
import { InjectionRows, useTable, ReplacementTable } from '../../vtsuite-telecommand-ui/src/special-tables.js';
import { decodeReplacement } from '../../vtsuite-telecommand-ui/src/special-decode.js';
import type { ParameterDefinition, TableInfo } from '../../vtsuite-telecommand-ui/src/parameter-table.js';
import { emptySpecial, specialKey, specialMatches, validSpecial, type SpecialCommand, type SpecialKind } from './special-commands.js';
import type { TcRead } from './command-fields.js';
import type { Json } from './model.js';

type Props = { read: TcRead; change(data: SpecialCommand): void };
function InjectionEditor({ data, read, change }: Props & { data: Extract<SpecialCommand, { kind: 'parameter_injection' }> }) {
  const search = useCallback(async (query: string, offset: number, signal: AbortSignal) => {
    const result = await read('parameter_table', { query, offset }, signal);
    return { info: result.info as TableInfo | null, rows: result.rows as ParameterDefinition[], total: Number(result.total) };
  }, [read]);
  const [refresh, setRefresh] = useState(0);
  const table = useTable({ search }, refresh);
  useEffect(() => {
    const reload = () => setRefresh(n => n + 1);
    window.addEventListener('vtsuite:parameter-table-replaced', reload);
    return () => window.removeEventListener('vtsuite:parameter-table-replaced', reload);
  }, []);
  const restoring = !!data.items.length && (!table.info || data.revision !== table.info.revision);
  const reload = () => setRefresh(n => n + 1);
  return <section className="vtc-pt" aria-label="参数注入">
    {(restoring || !table.info) && <div className="vtc-pt-bar"><strong>参数总表</strong>
      <span>{table.info ? table.info.filename + ' · ' + table.info.sheet : table.pending ? '读取中…' : '请先在遥控中加载参数总表'}</span>
      <button disabled={table.pending} onClick={reload}>刷新</button>
    </div>}
    {table.error && <p className="vt-test-inline-alert" role="alert">{table.error}</p>}
    {restoring && !table.pending && <p>正在编辑保存的参数版本。清空后可改用当前总表。</p>}
    {(restoring || table.info) && <InjectionRows table={table} refresh={reload} items={data.items} restoring={restoring}
      setItems={items => change({ ...data, items, revision: restoring ? data.revision : table.info!.revision })}/>}
  </section>;
}

export function SpecialEditor({ read, kind, data, parameters, change }: Props & {
  kind: SpecialKind; data?: SpecialCommand; parameters: Json;
}) {
  const raw = parameters[specialKey(kind)];
  let selected = data ?? emptySpecial(kind);
  if (!data && typeof raw === 'string' && kind === 'telemetry_replacement') {
    const rows = decodeReplacement(raw);
    if (rows) selected = { kind, rows };
  }
  if (!validSpecial(selected) || selected.kind !== kind || !specialMatches(selected, parameters)) {
    return <div className="vt-test-inline-alert" role="alert">
      无法还原专用条目，保留已存码字。<code>{String(raw ?? '')}</code>
      <button onClick={() => change(emptySpecial(kind))}>清空并重新编制</button>
    </div>;
  }
  return <div className="vt-test-special">
    <style>{'.vt-test-special{--tc-border:var(--vtsuite-border,#dce2ec);--tc-layer:var(--vtsuite-layer,#f4f6fa);--tc-layer2:var(--tc-layer);--tc-accent:#3563d4;--tc-muted:#657186}.vt-test-special .vtc-pt{padding:0}.vt-test-special .vtc-form-error{color:#bd2828}'}</style>
    {selected.kind === 'parameter_injection' ? <InjectionEditor data={selected} read={read} change={change}/> :
      <ReplacementTable rows={selected.rows.map((row, i) => ({ ...row, id: i + 1 }))}
        setRows={rows => change({ kind: 'telemetry_replacement', rows: rows.map(({ address, length, offset }) => ({ address, length, offset })) })}/>}
  </div>;
}
