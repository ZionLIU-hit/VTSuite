import React, { useState } from 'react';
import type { CurveMode, ReportOptions, ReportVariable } from './report-types.js';

type Definition = Record<string, unknown>;
type Props = {
  value?: ReportOptions;
  onChange(value: ReportOptions): void;
  browse?(complete: (definitions: Definition[]) => void): void;
  children?: React.ReactNode;
  scope?: string;
  calculated?: boolean;
};
const field: React.CSSProperties = { display: 'grid', minWidth: 0, gap: 3 };
const row: React.CSSProperties = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px 12px' };
const modes = { failure: '仅失败时出图', always: '始终出图', never: '只入表，不出图' } as const;
const flags = [['showThresholds', '判据阈值'], ['showWindow', '判读区间'], ['showCommands', '发令标记']] as const;
export const reportVariableKey = (v: ReportVariable) => JSON.stringify([v.sourceId ?? '', v.packetId ?? '', v.telemetryId]);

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

export function ReportSettings({ value, onChange, browse, children, scope, calculated }: Props) {
  const settings = value ?? {};
  const update = (patch: ReportOptions) => onChange({ ...settings, ...patch });
  const included = settings.include !== false;
  const plot = settings.plot ?? 'failure';
  const variables = Array.isArray(settings.variables) ? settings.variables.filter(v => v?.telemetryId) : [];
  const checked = (label: string, key: 'include' | typeof flags[number][0]) =>
    <label key={key} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
      <input type="checkbox" checked={settings[key] !== false} onChange={event => update({ [key]: event.target.checked })}/>{label}
    </label>;
  return <details style={{ marginTop: 7, minWidth: 0, borderTop: '1px solid var(--vt-test-line,var(--sm-border))' }}>
    <summary style={{ cursor: 'pointer', paddingBlock: 6, fontWeight: 600 }}>报告设置
      <small style={{ marginInlineStart: 8, fontWeight: 400 }}>{!included ? '仅计入汇总' : plot === 'never' ? modes.never : '写入明细表 · ' + modes[plot]}</small>
    </summary>
    {children}
    <div key={scope} style={{ display: 'grid', gap: 8, paddingBlock: 5 }}>
      <div style={row}>
        {checked('写入判读明细表', 'include')}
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
