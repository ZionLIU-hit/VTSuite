import { CriterionLine } from './telemetry-label.js';
import { ClockIcon } from './editor-card.js';
import React, { useEffect, useState } from 'react';
import { describeExpectation, summarizeDispatch, type Call, type Branch, type Expectation, type RunStep, type Step } from './model.js';
import { formatDuration } from './duration.js';

type Plan = Partial<Step> & { step_id: string; branches?: Branch[] };

// One cache per displayed run. Only request an opened row and never consult
// an editable draft or a publication that may have since been replaced.
export function planReader(call: Call, runId: string) {
  const cache = new Map<string, Promise<Plan>>();
  return (stepId: string) => {
    const prior = cache.get(stepId);
    if (prior) return prior;
    const pending = call<{ runId: string; stepPlan: Plan }>('test.run.snapshot', { runId, planStepId: stepId })
      .then(result => {
        if (result.runId !== runId || result.stepPlan?.step_id !== stepId)
          throw Error('未找到本次运行对应的步骤设定。');
        return result.stepPlan;
      }).catch(error => { cache.delete(stepId); throw error; });
    cache.set(stepId, pending);
    return pending;
  };
}

function Rule({ label, group, timing, limit }: {
  label: string; group?: Expectation | null; timing?: string; limit?: string;
}) {
  const lines = describeExpectation(group);
  const startDelay = group?.start_delay_ms;
  const stable = group?.stable_for_ms;
  const afterDelay = group?.after_condition_delay_ms;
  const maxAge = group?.max_age_ms;
  if (!timing && !lines.length && !stable && !startDelay && !afterDelay) return null;
  const multiple = lines.length > 2 && /^满足以下/.test(lines[0]);
  const logicLine = multiple ? lines[0] : '';
  const items = multiple ? lines.slice(1).map((text, i) => ({ index: i + 1, lineIndex: i + 1, text }))
    : lines.map((text, i) => ({ index: i + 1, lineIndex: i, text }));
  const timings = [
    startDelay ? '开始延迟 ' + formatDuration(startDelay) : '',
    stable ? '连续满足 ' + formatDuration(stable) : '',
    afterDelay ? '满足后延时 ' + formatDuration(afterDelay) : '',
    maxAge ? '数据有效期 ' + formatDuration(maxAge) : '',
    limit ?? '',
  ].filter(Boolean);
  const columns = items.length > 1 ? 2 : 1;
  const half = columns === 2 ? Math.ceil(items.length / 2) : items.length;
  const groups = columns === 2 ? [items.slice(0, half), items.slice(half)] : [items];
  return <div className="vt-run-rule vt-reading">
    <div className="vt-plan-head">
      <strong>{label}</strong>
      {timing && <span className="vt-plan-meta">{timing}</span>}
      {logicLine && <span className="vt-plan-meta">{logicLine}</span>}
      {timings.length > 0 && <span className="vt-plan-timing">
        <ClockIcon /><span>{timings.join(' · ')}</span>
      </span>}
    </div>
    {items.length > 0 && <div className="vt-reading-grid" data-columns={columns}>
      {groups.map((slice, col) => <div key={col} className="vt-reading-scroll vt-plan-scroll">
        <table>
          <colgroup><col style={{ width: '34px' }}/><col/></colgroup>
          <thead><tr><th>#</th><th>条件</th></tr></thead>
          <tbody>{slice.map(item => <tr key={item.index}>
            <td className="vt-num">{item.index}</td>
            <td><CriterionLine group={group} index={item.lineIndex} text={item.text}/></td>
          </tr>)}</tbody>
        </table>
      </div>)}
    </div>}
  </div>;
}

function Verdict({ group }: { group?: Expectation }) {
  return <Rule label="判读准则" group={group} limit={group?.timeout_ms ? '时限 ' + formatDuration(group.timeout_ms) : '不限时'}/>;
}

export function PlanRules({ plan, target, selected }: { plan: Plan; target?: RunStep; selected?: string }) {
  const dispatch = plan.dispatch;
  const branches = plan.branches ?? [];
  const conditional = dispatch?.mode === 'CONDITION' || !!describeExpectation(dispatch?.criteria_group).length;
  const waitLimit = conditional && !dispatch?.timeout_ms ? '不限时'
    : conditional || branches.length ? '时限 ' + formatDuration(dispatch?.timeout_ms ?? 15000) : undefined;
  const timing = summarizeDispatch(dispatch);
  const trigger = branches.length && timing === '立即执行' ? '等待唯一分支满足' : timing;
  const flags = [plan.require_manual_confirm && '人工确认', plan.establishes_anchor && '建立 ' + plan.establishes_anchor,
    plan.target_step_id && ('跳转至 ' + (target?.name || '目标步骤'))].filter(Boolean);
  return <div className="vt-run-plan" aria-label="固化步骤设定">
    <Rule label="步骤触发" group={dispatch?.criteria_group}
      timing={[trigger, ...flags].join(' · ')} limit={waitLimit}/>
    {!branches.length && <Verdict group={plan.expectation}/>}
    {branches.map((branch, index) => {
      const group = branch.expectation && Object.keys(branch.expectation).length ? branch.expectation : plan.expectation;
      return <div key={branch.branch_id || index} className="vt-run-branch">
        <strong>{branch.name || '分支 ' + (index + 1)}{selected && selected === branch.branch_id && ' · 已选中'}</strong>
        <Rule label="分支条件" group={branch.criteria_group}/>
        <Verdict group={group}/>
      </div>;
    })}
    {plan.description && <div className="vt-run-rule"><span>说明</span><div>{plan.description}</div></div>}
  </div>;
}

export function RunPlan({ step, steps, read }: { step: RunStep; steps: RunStep[]; read?: ReturnType<typeof planReader> }) {
  const [loaded, setLoaded] = useState<Plan>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!read) return;
    let closed = false;
    read(step.stepId).then(value => { if (!closed) setLoaded(value); })
      .catch(reason => { if (!closed) setError(reason?.message || '读取步骤设定失败。'); });
    return () => { closed = true; };
  }, [read, step.stepId, retry]);
  const plan = read ? loaded : step.stepPlan as Plan | undefined;
  if (plan && plan.step_id === step.stepId) return <PlanRules plan={plan}
    target={plan.target_step_id ? steps.find(row => row.stepId === plan.target_step_id) : undefined}
    selected={typeof step.branchId === 'string' ? step.branchId : undefined}/>;
  if (!read) return <div className="vt-run-plan">
    <Verdict group={step.expectation as Expectation | undefined}/>
    <span className="vt-test-muted">此归档缺少完整的步骤设定。</span>
  </div>;
  return error ? <div className="vt-run-plan" role="alert">{error}
    <button onClick={() => { setError(''); setRetry(n => n + 1); }}>重试</button></div>
    : <span className="vt-test-muted" role="status">正在读取步骤设定…</span>;
}
