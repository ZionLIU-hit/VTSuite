import React, { useMemo, useState } from 'react';
import { HistoryDialog } from '../../vtsuite-history/src/history-dialog.js';
import { VariableList } from '../../vtsuite-history/src/variable-list.js';
import { asJson, type Json } from './model.js';
import { telemetryCatalog } from './resource-focus.js';

export function TelemetryBrowser({ definitions, onSelect, onClose, limit = 30 }: {
  definitions: Json[]; onSelect(rows: Json[]): void; onClose(): void; limit?: number;
}) {
  const [query, setQuery] = useState('');
  const [keys, setKeys] = useState<string[]>([]);
  const catalog = useMemo(() => {
    const rows = telemetryCatalog(definitions).map(({ key, definition, id, name, detail }) => ({
      key, value: key, id, name, unit: String(definition.unit || ''),
      detail: [definition.variableName, detail].filter(Boolean).join(' · '),
      search: [definition.sourceSymbol, definition.subsystem, asJson(definition.identity).sourceId, asJson(definition.identity).packetId],
      definition,
    }));
    return { rows, lookup: new Map(rows.map(row => [row.key, row.definition])) };
  }, [definitions]);
  const selected = new Set(keys.filter(key => catalog.lookup.has(key)));
  const complete = (key?: string) => {
    const result = new Set(selected);
    if (key) result.add(key);
    if (result.size && result.size <= limit) onSelect(Array.from(result, id => catalog.lookup.get(id)!));
  };
  const title = '浏览选取 · ' + selected.size + ' / ' + limit;
  return <HistoryDialog title={title} className="wide vt-telemetry-browser" onClose={onClose}>
    <header><strong>{title}</strong><button type="button" className="vh-btn small" aria-label="关闭" onClick={onClose}>×</button></header>
    <div className="vh-dialog-body">
      <VariableList<string> rows={catalog.rows} selected={selected} limit={limit} label="遥测参数" empty="请先加载遥测协议"
        query={query} onQuery={setQuery} onAccept={complete}
        onToggle={key => setKeys(selected.has(key) ? [...selected].filter(id => id !== key) : [...selected, key])}/>
    </div>
    <footer>
      <button type="button" className="vh-btn" disabled={!selected.size} onClick={() => setKeys([])}>清空已选</button>
      <span className="vh-flex"/>
      <button type="button" className="vh-btn" onClick={onClose}>取消</button>
      <button type="button" className="vh-btn vtm-confirm-action" disabled={!selected.size} onClick={() => complete()}>完成</button>
    </footer>
  </HistoryDialog>;
}
