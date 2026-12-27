import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { MonitorController } from '../../vtsuite-monitoring/src/controller.js';
import { sampleText } from '../../vtsuite-monitoring/src/counter.js';
import { criteriaSummary, intervalSummary, modes, truthText, type Json } from '../../vtsuite-monitoring/src/model.js';
import { readMonitorReport } from '../../vtsuite-monitoring/src/report-items.js';
import type { ReportRun } from '../../vtsuite-library-ui/src/report-types.js';
import { Dialog, Empty, Status } from './components.js';

const labels: Record<string,string> = {RUNNING:'运行中', PAUSED:'已暂停', STOPPED:'已停止'};
const elapsed = (ms?: number) => typeof ms === 'number' && ms >= 0 ? (ms / 1000).toFixed(1) + ' s' : '—';

export function IndependentMonitor({controller: c, modelId, active, openReport, openLibrary, onAlert}: {
  controller: MonitorController; modelId: string; active: boolean;
  openReport(run: ReportRun): void; openLibrary?(): void;
  onAlert?(alert: { title: string; message: string; icon?: 'Warning' | 'Error' }): void;
}) {
  const s = useSyncExternalStore(c.subscribe, c.getSnapshot, c.getSnapshot);
  const [stop, setStop] = useState<string>();
  const seenAlarms = React.useRef<{ modelId: string; seeded: boolean; keys: Set<string> }>({
    modelId: '', seeded: false, keys: new Set(),
  });
  const profile = s.profiles.find(p => p.profile_id === s.selected);
  const runtime = s.runtime.profileId === s.selected ? s.runtime : profile?.runtime ?? {};
  const rows = new Map<string, Json>((runtime.rules ?? []).map((row: Json) => [row.ruleId, row]));
  const live = runtime.state === 'RUNNING' || runtime.state === 'PAUSED';
  const disabled = !!s.busy;
  useEffect(() => {
    if (!active) return;
    if (c.getSnapshot().modelId === modelId) void c.refresh();
    else c.selectModel(modelId);
  }, [c, active, modelId]);
  useEffect(() => {
    if (!active || !s.selected || disabled) return;
    return c.watchVisible(900);
  }, [active, c, disabled, modelId, s.selected, runtime.sessionId]);

  useEffect(() => {
    if (!onAlert || !modelId || !profile) return;
    if (seenAlarms.current.modelId !== modelId) {
      seenAlarms.current = { modelId, seeded: false, keys: new Set() };
    }
    const fresh: string[] = [];
    for (const [ruleId, row] of rows) {
      if (!row?.activeAlarm || row.acknowledged || !row.alarmEventId) continue;
      const key = `${ruleId}:${row.alarmEventId}`;
      if (seenAlarms.current.keys.has(key)) continue;
      seenAlarms.current.keys.add(key);
      if (seenAlarms.current.seeded) {
        const ruleName = profile.groups.flatMap((g: Json) => g.rules).find((r: Json) => r.rule_id === ruleId)?.name ?? ruleId;
        fresh.push(`「${profile.name}」规则「${ruleName}」触发告警`);
      }
    }
    if (!seenAlarms.current.seeded) {
      seenAlarms.current.seeded = true;
      return;
    }
    if (fresh.length) {
      onAlert({ title: 'VTSuite 独立判读告警', message: fresh.slice(0, 6).join('\n'), icon: 'Warning' });
    }
  }, [onAlert, modelId, profile, runtime]);

  return <section className="vt-independent" aria-label="独立判读监视" aria-busy={disabled}>
    <div className="vt-monitor-run-banner vt-independent-bar">
      <div className="vt-monitor-run-title">
      <label title={profile?.name}>判读准则
        <select aria-label="选择判读准则" value={s.selected} disabled={disabled || !s.profiles.length}
          onChange={e => c.select(e.target.value)}>
          {!s.profiles.length && <option value="">暂无准则</option>}
          {s.profiles.map(p => {
            const state = p.profile_id !== s.selected && p.runtime?.state;
            return <option key={p.profile_id} value={p.profile_id}>{p.name}{state && labels[state] && state !== 'STOPPED' ? ' · ' + labels[state] : ''}</option>;
          })}
        </select>
      </label>
      {profile && <><Status value={labels[runtime.state] ? runtime.state : '未运行'}/>
        {typeof runtime.elapsedMs === 'number' && <span className="vt-monitor-meta">运行 {elapsed(runtime.elapsedMs)}</span>}</>}
      </div>
      <div className="vt-test-actions">
      <button disabled={disabled} onClick={() => void c.refresh()}>刷新</button>
      {profile && (live ? <>
        <button disabled={disabled} onClick={() => void c.control(runtime.state === 'PAUSED' ? 'resume' : 'pause')}>
          {runtime.state === 'PAUSED' ? '继续判读' : '暂停'}</button>
        <button disabled={disabled} className="vt-test-danger" onClick={() => setStop(runtime.sessionId)}>停止判读…</button>
      </> : <>
        {runtime.sessionId && <button disabled={disabled} onClick={() => void c.run('读取报告', async () => {
          openReport(await readMonitorReport(c,modelId,s.selected,runtime.sessionId));
        })}>查看报告</button>}
        <button className="vt-test-primary" disabled={disabled || profile.validation?.status === 'ERROR'}
          onClick={() => void c.control('start')}>开始判读</button>
      </>)}
      </div>
    </div>
    {s.error && <div className="vt-test-inline-alert" role="alert">{s.error}
      <button aria-label="关闭错误" onClick={() => c.patch({error:''})}>×</button></div>}
    {!profile ? <Empty title={s.busy || '暂无判读准则'} actions={!disabled && openLibrary && <button onClick={openLibrary}>打开判读库</button>}>
      请先在判读库保存准则，再刷新列表，即可独立监视遥测。
    </Empty> : <div className="vt-pr-list vt-independent-list">
      {profile.validation?.errors?.length > 0 && <p className="vt-test-inline-alert">{profile.validation.errors.join('，')}</p>}
      {runtime.reminders?.length > 0 && <p className="vt-test-inline-alert">遥测未更新　{runtime.reminders.map((r:Json) => r.name || r.telemetryId).join('、')}</p>}
      <table>
        <thead><tr><th>规则 / 模式</th><th>生效区间</th><th>内容 / 实测</th><th>状态</th><th>操作</th></tr></thead>
        <tbody>{profile.groups.flatMap((g:Json) => g.rules.map((rule:Json,index:number) => {
          const row = rows.get(rule.rule_id);
          const mode = modes.find(([key]) => key === rule.judgement_interval.requirement)?.[1];
          const measured = (row?.evidence?.criteria ?? []).map((sample:Json) => sampleText(sample, '')).filter(Boolean).join('，');
          const state = rule.enabled === false ? '未启用' : row?.stateText || '未运行';
          const tone = row?.activeAlarm || state==='失败' ? 'bad' : state==='通过' ? 'good' : live && row && rule.enabled!==false ? 'active' : 'pending';
          return <React.Fragment key={rule.rule_id}>
            {!index && g.name && <tr><td className="vt-run-phase-heading" colSpan={5}>{g.name}</td></tr>}
            <tr data-alarm={!!row?.activeAlarm}>
            <td><strong>{rule.name}</strong><small>{mode}</small></td>
            <td>{intervalSummary(rule)}{typeof row?.intervalElapsedMs === 'number' && <small>区间用时 {elapsed(row.intervalElapsedMs)}</small>}</td>
            <td>{rule.assertion.criteria.map((criterion:Json) => criteriaSummary(criterion)).join(rule.assertion.logic === 'OR' ? ' 或 ' : ' 且 ')}
              {measured && <small>{measured}</small>}</td>
            <td><span className="vt-pr-state-badge" data-tone={tone}>{state}</span>
              {row && <small>{row.reason || truthText(row.assertionTruth)}</small>}</td>
            <td className="vt-pr-row-actions">
              {row?.activeAlarm && !row.acknowledged && row.alarmEventId &&
                <button disabled={disabled} onClick={() => void c.run('确认告警', async () => {
                  await c.request('acknowledge',{profileId:s.selected,eventId:row.alarmEventId});
                  await c.poll();
                })}>确认告警</button>}
            </td>
          </tr></React.Fragment>;
        }))}</tbody>
      </table>
    </div>}
    {stop && live && stop === runtime.sessionId && <Dialog title="停止判读" close={() => setStop(undefined)}
      actions={<><button onClick={() => setStop(undefined)}>取消</button>
        <button className="vt-test-danger" disabled={disabled} onClick={() => {
          setStop(undefined);
          void c.control('stop');
        }}>停止判读</button></>}>
      停止「{profile?.name}」的独立判读？未结束的区间按主动停止记录。
    </Dialog>}
  </section>;
}
