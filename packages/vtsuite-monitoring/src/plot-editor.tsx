import React from 'react';
import { plotReport, type Json } from './model.js';

export function PlotEditor({ rule, browse, update }: {
  rule: Json; browse(): void; update(change: (rule: Json) => void): void;
}) {
  const criteria: Json[] = rule.assertion.criteria;
  const report = plotReport(rule.report, criteria);
  const setReport = (patch: Json) => update(r => { r.report = { ...report, ...patch }; });
  const move = (index: number, delta: -1 | 0 | 1) => update(r => {
    const rows: Json[] = r.assertion.criteria;
    const [row] = rows.splice(index, 1);
    if (delta) rows.splice(index + delta, 0, row);
    r.report = plotReport(report, rows);
  });
  return <section className="vtsm-plot-editor">
    <header>
      <strong>绘图变量</strong><span>{criteria.length} 项</span>
      <button type="button" onClick={browse}>浏览选取绘图变量…</button>
    </header>
    <div className="vtsm-info-grid">
      <label>图表标题<input placeholder={rule.name || '自动生成'} maxLength={128}
        value={report.title ?? ''} onChange={event => setReport({ title: event.currentTarget.value })}/></label>
      <label>曲线布局<select aria-label="曲线布局" value={report.plotLayout}
        onChange={event => setReport({ plotLayout: event.currentTarget.value })}>
        <option value="separate">上下分图</option><option value="overlay">同图叠加</option>
      </select></label>
    </div>
    <div className="vtsm-plot-rows">
      {criteria.length ? <table>
        <thead><tr><th>遥测变量</th><th>阶梯线</th><th>操作</th></tr></thead>
        <tbody>{criteria.map(({ criterion_id, telemetry_id: id, telemetry_name }, i) => {
          const name = telemetry_name || id;
          return <tr key={criterion_id}>
            <td title={name + ' · ' + id}>{name}{name !== id && <small> · {id}</small>}</td>
            <td><input type="checkbox" aria-label={name + '阶梯线'} checked={report.stepIds.includes(id)}
              onChange={event => setReport({ stepIds: event.currentTarget.checked
                ? [...report.stepIds, id] : report.stepIds.filter((item: string) => item !== id) })}/></td>
            <td>
              <button type="button" aria-label={'上移' + name} disabled={!i} onClick={() => move(i, -1)}>上移</button>
              <button type="button" aria-label={'下移' + name} disabled={i === criteria.length - 1} onClick={() => move(i, 1)}>下移</button>
              <button type="button" aria-label={'移除' + name} onClick={() => move(i, 0)}>移除</button>
            </td>
          </tr>;
        })}</tbody>
      </table> : <p>可一次选取多个遥测变量。</p>}
    </div>
    <small>启动前请开启遥测历史记录。各曲线共用时间轴，飞行阶段标志等离散量可勾选阶梯线。</small>
  </section>;
}
