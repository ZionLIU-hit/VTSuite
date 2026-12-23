import React from 'react';
import { resourceCategory } from '../../vtsuite-library/src/resource-kinds.js';
import type { UiSource } from './remote.js';

export function UnavailableSources({ sources, busy, edit, unregister, unregisterAll, menu }: {
  sources: readonly UiSource[];
  busy: boolean;
  edit(source: UiSource): void;
  unregister(source: UiSource): void;
  unregisterAll(sources: UiSource[]): void;
  menu(event: React.MouseEvent, source: UiSource): void;
}) {
  const missing = sources.filter(source => !source.exists);
  if (!missing.length) return null;
  return <details className="vt-resource-group vt-unavailable" aria-label="不可访问的登记">
    <summary>不可访问的登记 <span>{missing.length}</span></summary>
    <header>
      <small>暂时离线可保留登记，恢复后刷新。取消登记只移除引用。</small>
      <button type="button" className="vt-danger" disabled={busy}
        onClick={() => unregisterAll(missing)}>取消所有登记（{missing.length}）</button>
    </header>
    <div className="vt-unavailable-list">
      {missing.map(source => <article key={source.id} className="vt-source"
        onContextMenu={event => menu(event, source)}>
        <div className="vt-source-detail">
          <div><strong>{source.displayName || source.absolutePath.split(/[\\/]/).at(-1)}</strong>
            <span className="vt-status warning">不可访问</span>
            <small>{resourceCategory(source)} · {source.type === 'directory' ? '目录' : '文件'}</small>
          </div>
          <code>{source.absolutePath}</code>
        </div>
        <div className="vt-source-actions">
          <button type="button" disabled={busy} aria-label={'修改登记 ' + source.absolutePath}
            onClick={() => edit(source)}>修改登记</button>
          <button type="button" className="vt-danger" disabled={busy} aria-label={'取消登记 ' + source.absolutePath}
            onClick={() => unregister(source)}>取消登记</button>
        </div>
      </article>)}
    </div>
  </details>;
}
