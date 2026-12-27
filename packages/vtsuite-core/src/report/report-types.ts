import type { CurveMode } from './criterion-curves.js';
export type { CurveMode } from './criterion-curves.js';
export interface ReportCalculation {
  method:string; inputs:ReportVariable[]; maxSkewMs?:number; label:string;
  maximumDataAgeMs?:number; criterion:Record<string,any>;
}
export interface ReportVariable {
  telemetryId: string; name?: string; sourceId?: string; packetId?: string; unit?: string;
}
export interface ReportOptions {
  /** STEP predicate variables only. Omitted selects all, an empty list selects none. */
  plotVariableKeys?: string[];
  plotLayout?: 'separate'|'overlay';
  stepIds?: string[];
  curveMode?: CurveMode;
  include?: boolean; plot?: 'always'|'failure'|'never'; beforeSec?: number; afterSec?: number;
  title?: string; group?: string; variables?: ReportVariable[];
  showThresholds?: boolean; showWindow?: boolean; showCommands?: boolean;
}
export const reportVerdictLabels = {
  PASS: '通过', FAIL: '失败', INCOMPLETE: '未完成', NOT_RUN: '未执行',
  SKIPPED_BY_SELECTION: '未选择', SKIPPED: '已跳过', INFO: '记录',
} as const;
export interface ReportPhase {
  id:string; name:string; status:string; startNs?:string; endNs?:string; durationMs?:number; enteredAtUtc?:string; exitedAtUtc?:string;
  enter:string; exit:string; reason?:string;
}
export interface ReportItem {
  phaseId?:string; phaseName?:string;
  plotOnly?: boolean; processAlert?: boolean;
  calculations?: ReportCalculation[]; directVariables?: ReportVariable[]; rawVariables?: ReportVariable[];
  id: string; name: string; verdict: keyof typeof reportVerdictLabels;
  ruleId?: string; ruleGroup?: string; runTime?: boolean;
  requirement: string; actual: string; actualItems?: { text: string; failed?: boolean }[]; startNs?: string; endNs?: string;
  variables: ReportVariable[]; thresholds?: number[]; violationNs?: string;
  options?: ReportOptions; selected: boolean; plot: boolean;
  png?: string; warning?: string; caption?: string;
  extraFigures?: {png: string; title: string; caption?: string}[];
  trigger?: string;
}
export interface ReportRun {
  phases?:ReportPhase[]; initialStateNote?:string; endDescription?:string;
  modelId: string; runId: string; name: string; kind: 'testing'|'monitoring'; status: string;
  startedAtUtc?: string; finishedAtUtc?: string; databasePath?: string;
  version?: string; mode?: string; evidenceSha256?: string; notes?: string;
  commands: {timeNs: string; name: string}[]; items: ReportItem[]; anomalies: string[];
}
export interface ReportExport {
  runs: ReportRun[]; filename: string; append?: boolean; xlsx?: boolean; images?: boolean;
  notes?: string; title?: string; sourceId?: string; relativePath?: string;
}
export type RenderReportPlot = (run: ReportRun, item: ReportItem) => Promise<{png: string; warning?: string; caption?: string}>;
export type ExportReport = (input: ReportExport) => Promise<{path: string; warnings?: string[]}>;
export type ReportPolicy = 'manual'|'preview'|'auto';
export interface ReportBridge {
  open(runs: ReportRun[], automatic?: boolean): void;
  policy(): ReportPolicy;
  setPolicy(policy: ReportPolicy): void;
}
