import React, { useState } from 'react';
import type { CurveMode, ReportOptions, ReportVariable } from './report-types.js';

type Definition = Record<string, unknown>;
type Props = {
  stepVariables?: ReportVariable[];
  hasFormula?: boolean;
  value?: ReportOptions;
  onChange(value: ReportOptions): void;
  browse?(complete: (definitions: Definition[]) => void): void;
  children?: React.ReactNode;
  scope?: string;
  calculated?: boolean;
  processRule?: boolean;
};
const field: React.CSSProperties = { display: 'grid', minWidth: 0, gap: 3 };
const row: React.CSSProperties = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px 12px' };
const modes = { failure: '仅失败时出图', always: '始终出图', never: '只入表，不出图' } as const;
const flags = [['showThresholds', '判据阈值'], ['showWindow', '判读区间'], ['showCommands', '发令标记']] as const;
export const reportVariableKey = (v: ReportVariable) => JSON.stringify([v.sourceId ?? '', v.packetId ?? '', v.telemetryId]);

/** Resolve a legacy unqualified selection only when the archive has a single matching binding. */
export function selectedReportVariables(variables: ReportVariable[], keys?: string[]) {
  const all = [...new Map(variables.map(v => [reportVariableKey(v), v])).values()];
  if (!Array.isArray(keys)) return all;
  const selected = new Set(keys);
  const counts = new Map<string, number>();
  for (const v of all) counts.set(v.telemetryId, (counts.get(v.telemetryId) ?? 0) + 1);
  return all.filter(v => selected.has(reportVariableKey(v)) || counts.get(v.telemetryId) === 1 &&
    selected.has(reportVariableKey({ telemetryId: v.telemetryId })));
}

const internalId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
export function ReportVariableChoices({ variables, options, update }: {
  variables: ReportVariable[]; options?: ReportOptions; update(keys?: string[]): void;
}) {
  const all = selectedReportVariables(variables);
  const picked = new Set(selectedReportVariables(all, options?.plotVariableKeys).map(reportVariableKey));
  const counts = new Map<string, number>();
  const sources = new Map<string, number>(), packets = new Map<string, number>();
  for (const v of all) {
    counts.set(v.telemetryId, (counts.get(v.telemetryId) ?? 0) + 1);
    if (v.sourceId && !sources.has(v.sourceId)) sources.set(v.sourceId, sources.size + 1);
    if (v.packetId && !packets.has(v.packetId)) packets.set(v.packetId, packets.size + 1);
  }
  if (!all.length) return null;
  const toggle = (key: string) => {
    const next = new Set(picked);
    if (next.has(key)) next.delete(key); else next.add(key);
    update(next.size === all.length ? undefined : all.map(reportVariableKey).filter(k => next.has(k)));
  };
  return <div className="vtr-variable-choices" role="group" aria-label="判据曲线">
    <div className="vtr-variable-actions">
      <strong>判据曲线</strong><small>已选 {picked.size} / {all.length}</small>
      <button type="button" disabled={picked.size === all.length} onClick={() => update(undefined)}>全选</button>
      <button type="button" disabled={!picked.size} onClick={() => update([])}>清空</button>
    </div>
    <div className="vtr-variable-list">
      {all.map(v => {
        const key = reportVariableKey(v);
        const parts = [v.name && v.name !== v.telemetryId ? v.telemetryId : ''];
        if ((counts.get(v.telemetryId) ?? 0) > 1) {
          if (v.sourceId) parts.push(internalId.test(v.sourceId) ? '来源 ' + sources.get(v.sourceId) : v.sourceId);
          if (v.packetId) parts.push(internalId.test(v.packetId) ? '分包 ' + packets.get(v.packetId) : v.packetId);
        }
        const label = v.name || v.telemetryId, detail = parts.filter(Boolean).join(' · ');
        return <label key={key} data-checked={picked.has(key)} title={[label, detail].filter(Boolean).join(' · ')}>
          <input type="checkbox" checked={picked.has(key)} onChange={() => toggle(key)}/>
          <span>{label}{detail && <small> · {detail}</small>}</span>
        </label>;
      })}
    </div>
    {!picked.size && <small role="status">{options?.variables?.length
      ? '未选择判据变量，仅绘制对比曲线。' : '未选择出图变量。请勾选变量，或仅导出文字结果。'}</small>}
  </div>;
}

// Keep references only. Neither a full definition nor a copy of live data belongs to the report settings.
export function reportVariable(definition: Definition): ReportVariable | undefined {
  const ref = definition.identity && typeof definition.identity === 'object' ? definition.identity as Definition : {};
  const telemetryId = String(ref.telemetryId ?? definition.telemetryId ?? definition.id ?? '').trim();
  if (!telemetryId) return;
  return {
    telemetryId,
    sourceId: String(ref.sourceId ?? definition.sourceId ?? ''),
    packetId: String(ref.packetId ?? definition.packetId ?? ''),
    name: String(definition.name || telemetryId),
    unit: String(definition.unit ?? ''),
  };
}

export function addReportVariables(current: ReportVariable[], picked: Definition[]): ReportVariable[] {
  const variables = new Map(current.map(v => [reportVariableKey(v), v]));
  for (const definition of picked) {
    const variable = reportVariable(definition);
    if (variable) variables.set(reportVariableKey(variable), variable);
  }
  return [...variables.values()];
}

function Margin({ label, value = 5, onChange }: { label: string; value?: number; onChange(seconds: number): void }) {
  const [draft, setDraft] = useState<string>();
  const valid = (s: string) => /^\d+(\.\d{0,3})?$/.test(s) && Number(s) <= 86400;
  const invalid = draft !== undefined && !valid(draft);
  return <label style={field}>{label}（s）
    <input inputMode="decimal" value={draft ?? value} aria-invalid={invalid}
      onChange={event => {
        const text = event.currentTarget.value;
        setDraft(text);
        if (valid(text)) onChange(Number(text));
      }}
      onBlur={() => setDraft(undefined)} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}/>
    {invalid && <small role="alert">请输入 0 至 86400 秒，最多三位小数</small>}
  </label>;
}

export function CurveModeSelect({value, onChange}: {value?:CurveMode; onChange(mode:CurveMode):void}) {
  return <select aria-label="曲线内容" value={value ?? 'inputs'} onChange={e=>onChange(e.target.value as CurveMode)}>
    <option value="inputs">原始变量同图</option>
    <option value="result">仅计算结果</option>
    <option value="both">原始变量和计算结果</option>
  </select>;
}

export function ReportSettings({ value, onChange, browse, children, scope, calculated, processRule, stepVariables, hasFormula }: Props) {
  const settings = value ?? {};
  const update = (patch: ReportOptions) => onChange({ ...settings, ...patch });
  const included = settings.include !== false;
  const byException = processRule && settings.include == null;
  const plot = settings.plot ?? 'failure';
  const variables = Array.isArray(settings.variables) ? settings.variables.filter(v => v?.telemetryId) : [];
  const checked = (label: string, key: 'include' | typeof flags[number][0]) =>
    <label key={key} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
      <input type="checkbox" checked={settings[key] !== false} onChange={event => update({ [key]: event.target.checked })}/>{label}
    </label>;
  return <details style={{ marginTop: 7, minWidth: 0, borderTop: '1px solid var(--vt-test-line,var(--sm-border))' }}>
    <summary style={{ cursor: 'pointer', paddingBlock: 6, fontWeight: 600 }}>报告设置
      <small style={{ marginInlineStart: 8, fontWeight: 400 }}>{!included ? '仅计入汇总' : byException && plot !== 'always' ? '异常或未完成时入表' : plot === 'never' ? modes.never : '写入明细表 · ' + modes[plot]}</small>
    </summary>
    {children}
    <div key={scope} style={{ display: 'grid', gap: 8, paddingBlock: 5 }}>
      <div style={row}>
        {processRule ? <label style={row}>写入判读明细表
          <select value={settings.include == null ? 'auto' : settings.include ? 'yes' : 'no'}
            onChange={e => update({include:e.target.value === 'auto' ? undefined : e.target.value === 'yes'})}>
            <option value="auto">异常或未完成时</option>
            <option value="yes">始终写入</option>
            <option value="no">仅计入汇总</option>
          </select>
        </label> : checked('写入判读明细表', 'include')}
        {byException && plot === 'always' && <small>始终出图时同步写入明细。</small>}
        {included && <select aria-label="自动出图" value={plot}
          onChange={event => update({ plot: event.target.value as ReportOptions['plot'] })}>
          {Object.entries(modes).map(([mode, text]) => <option key={mode} value={mode}>{text}</option>)}
        </select>}
        {calculated && <label style={row}>曲线内容
          <CurveModeSelect value={settings.curveMode} onChange={curveMode=>update({curveMode})}/>
        </label>}
        {!included ? <small>仍计入报告汇总，不写入明细表。</small> :
          plot === 'never' && <small>保留判读项、测试结果和结论。</small>}
      </div>
      {included && plot !== 'never' && <>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2,minmax(0,1fr))', maxWidth: 680, alignItems: 'start', gap: '8px 14px' }}>
          <Margin label="前置时间" value={settings.beforeSec} onChange={beforeSec => update({ beforeSec })}/>
          <Margin label="后置时间" value={settings.afterSec} onChange={afterSec => update({ afterSec })}/>
          <label style={field}>图表标题<input value={settings.title ?? ''} placeholder="自动生成" maxLength={128}
            onChange={event => update({ title: event.target.value })}/></label>
          <label style={field}>图表分组<input value={settings.group ?? ''} placeholder="自动" maxLength={64}
            onChange={event => update({ group: event.target.value })}/></label>
        </div>
        <div style={row}>{flags.map(([key, label]) => checked(label, key))}</div>
        {stepVariables && <ReportVariableChoices variables={stepVariables} options={settings}
          update={plotVariableKeys => update({ plotVariableKeys })}/>}
        {hasFormula && <small>公式引用的变量可在报告预览中选择。</small>}
        <div style={row}>
          {browse && <button type="button" onClick={() => browse(selection => {
            if (selection.length) update({ variables: addReportVariables(variables, selection) });
          })}>浏览选取对比曲线…</button>}
          {browse && <small>对比曲线不参与判读。</small>}
        </div>
        <div style={{ ...row, gap: 6 }}>
          {variables.map((variable, index) => {
            const name = variable.name && variable.name !== variable.telemetryId
              ? variable.name + ' · ' + variable.telemetryId : variable.telemetryId;
            return <span key={reportVariableKey(variable)} style={{ ...row, gap: 5, background: 'color-mix(in srgb, currentColor 6%, transparent)', borderRadius: 5, padding: '2px 6px', overflowWrap: 'anywhere' }}>{name}{' '}
              <button type="button" style={{ padding: '0 3px', border: 0, minHeight: 'auto', background: 'transparent' }} aria-label={'移除对比曲线 ' + name} onClick={() =>
                update({ variables: variables.filter((_, n) => n !== index) })}>×</button>
            </span>;
          })}
        </div>
      </>}
    </div>
  </details>;
}
