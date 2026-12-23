import React, { useMemo } from 'react';
import { previewProtocolMerge, type PacketConflictAction } from './batch-exchange.js';
import type { TelemetryController, TmState } from './controller.js';

const labels = { skip: '跳过', append: '追加遥测', replace: '替换包内遥测' };

export function PacketPlan({ controller, state }: { controller: TelemetryController; state: TmState }) {
  const target = state.editor?.importTarget;
  const sourceName = state.editor?.sourceName || '导入分包';
  const plan = useMemo(() => {
    if (!target || target.packet) return;
    try {
      const rows = previewProtocolMerge(
        { ...target.base.metadata, telemetry: target.base.definitions },
        { ...state.metadata, telemetry: state.definitions }, target.actions ?? {}, sourceName);
      return { rows };
    } catch (error) { return { error: (error as Error).message }; }
  }, [target, state.metadata, state.definitions, sourceName]);
  if (!plan) return null;
  if (!plan.rows) return <div role="alert" className="vtm-offset-error">{plan.error}</div>;
  const { rows } = plan;
  const matches = rows.filter(row => row.targetId);
  const counts = { add: 0, append: 0, replace: 0, skip: 0, error: 0 };
  for (const row of rows) counts[row.error ? 'error' : row.action]++;
  const applyAll = (action: PacketConflictAction) =>
    controller.setMergeActions(Object.fromEntries(matches.map(row => [row.id, action])));
  return <details className="vtm-packet-plan" key={target!.resourceId} open={!!(matches.length || counts.error)}>
    <summary>分包处理
      {counts.add > 0 && <span>新增 {counts.add}</span>}
      {counts.append > 0 && <span>追加 {counts.append}</span>}
      {counts.replace > 0 && <strong>替换 {counts.replace}</strong>}
      {counts.skip > 0 && <span>跳过 {counts.skip}</span>}
      {counts.error > 0 && <strong className="vtm-plan-error">冲突 {counts.error}</strong>}
      {rows.length > 0 && counts.skip === rows.length && <span>请选择要追加或替换的分包</span>}
    </summary>
    <div className="vtm-plan-body">
      {matches.length > 1 && <div className="vtm-plan-actions" role="group" aria-label="批量设置已匹配分包">
        <span>已匹配 {matches.length} 个分包</span>
        {(['skip', 'append', 'replace'] as const).map(action =>
          <button type="button" key={action} disabled={!!state.busy}
            onClick={() => applyAll(action)}>全部{labels[action]}</button>)}
      </div>}
      <div className="vtm-plan-content" role="table" aria-label="分包写入计划">
        <div role="row" className="vtm-plan-head">
          <span role="columnheader">来源分包</span><span role="columnheader">遥测项</span>
          <span role="columnheader">目标分包</span><span role="columnheader">写入方式</span>
        </div>
        {rows.map((row, index) => <div role="row" className="vtm-plan-entry" key={index + ':' + row.id}>
          <span role="cell" className="vtm-plan-name" title={row.name}>{row.name}</span>
          <span role="cell" className="vtm-plan-count">{row.count}</span>
          <div role="cell" className="vtm-plan-target">
            {row.targetId && <span title={row.targetName}>{row.targetName}</span>}
            {row.error && <span className="vtm-plan-error" role="alert">{row.error}</span>}
            {!row.error && !row.targetId && <span title={row.name}>{row.name}</span>}
          </div>
          <div role="cell" className="vtm-plan-choice">
            {!row.targetId ? <span>{row.error ? '待解决' : '新建分包'}</span> :
              <select aria-label={row.name + ' 的写入方式'} value={row.action} disabled={!!state.busy}
                onChange={e => controller.setMergeActions({ ...target?.actions, [row.id]: e.target.value as PacketConflictAction })}>
                {Object.entries(labels).map(([action, label]) => <option value={action} key={action}>{label}</option>)}
              </select>}
          </div>
        </div>)}
      </div>
    </div>
  </details>;
}
