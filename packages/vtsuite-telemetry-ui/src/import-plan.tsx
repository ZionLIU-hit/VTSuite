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
  const count = (action: string) => rows.filter(r => !r.error && r.action === action).length;
  const errors = rows.filter(row => row.error);
  const applyAll = (action: PacketConflictAction) =>
    controller.setMergeActions(Object.fromEntries(matches.map(row => [row.id, action])));
  return <details className="vtm-packet-plan" key={target!.resourceId} open={!!(matches.length || errors.length)}>
    <summary>分包处理
      <span>{count('add')} 新增</span>
      {count('append') > 0 && <span>{count('append')} 追加</span>}
      {count('replace') > 0 && <strong>{count('replace')} 替换</strong>}
      {count('skip') > 0 && <span>{count('skip')} 跳过</span>}
      {!!rows.length && count('skip') === rows.length && <span>请选择需要追加或替换的分包</span>}
      {errors.length > 0 && <strong>{errors.length} 冲突</strong>}
    </summary>
    {matches.length > 1 && <div className="vtm-plan-all">已匹配的 {matches.length} 个包
      {(['skip', 'append', 'replace'] as const).map(action =>
        <button type="button" key={action} disabled={!!state.busy} onClick={() => applyAll(action)}>全部{labels[action]}</button>)}
    </div>}
    <div className="vtm-plan-list">
      {rows.map(row => <div className="vtm-plan-row" key={row.id}>
        <b title={row.name}>{row.name}</b><span>{row.count} 项</span>
        {row.error ? <strong role="alert">{row.error}</strong> :
          <span title={row.targetName}>{row.targetId ? '匹配到 ' + row.targetName : '新建分包'}</span>}
          {!row.targetId ? <span>新增</span> :
            <select aria-label={row.name + ' 的写入方式'} value={row.action} disabled={!!state.busy}
              onChange={e => controller.setMergeActions({ ...target?.actions, [row.id]: e.target.value as PacketConflictAction })}>
              {Object.entries(labels).map(([action, label]) => <option value={action} key={action}>{label}</option>)}
            </select>}
      </div>)}
    </div>
  </details>;
}
