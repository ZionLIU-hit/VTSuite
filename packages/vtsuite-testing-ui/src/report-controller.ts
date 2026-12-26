import type { ReportBridge, ReportExport, ReportPolicy, ReportRun, RenderReportPlot } from '../../vtsuite-library-ui/src/report-types.js';
import { type Call, type Run, isLive } from './model.js';
import { readRunSnapshot } from './run-control.js';
import { readReportRun } from './report-run.js';
import { prepareReport, reportFolder } from './report-preview.js';
import { exportReport } from './report-upload.js';

type Locations = {sources: {id: string; displayName: string; path: string}[]; defaultRoot: string};
export type ReportDraft = {title:string; notes:string; filename:string; runs:ReportRun[]};
type View = {policy: ReportPolicy; runs?: ReportRun[]; locations?: Locations; serial: number};
type Host = {
  call(id: string): Call; show(): void; notify(modelId: string, message: string, error?: boolean): void;
  renderPlot: RenderReportPlot;
};
const setting = (id: string) => 'vtsuite.report.mode.' + id;
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

export function automaticFilename(run: ReportRun) {
  const start = new Date(run.startedAtUtc || Date.now());
  const date = Number.isFinite(start.getTime()) ? start.toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'}) : '';
  const stem = run.name.trim().replace(/^[. ]+/, '').slice(0, 64) || '运行';
  return ['测试报告',stem,date,(run.evidenceSha256 || run.runId).slice(-10)].filter(Boolean).join('-')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') + '.docx';
}

/** Owned by the plugin, so switching from the runtime tab to telemetry does not lose completion events. */
export class ReportController implements ReportBridge {
  private modelId = '';
  private since = 0;
  private view: View = {policy:'preview',serial:0};
  private listeners = new Set<() => void>();
  private jobs = Promise.resolve();
  private seen = new Set<string>();
  private generation = 0;
  private pending?: Promise<{runs?: Run[]; run?: Run}>;
  private observedAt?: number;
  private suspended = false;
  private draft?: ReportDraft;
  rememberDraft = (draft: ReportDraft) => { if (this.view.runs && !this.suspended) this.draft = draft; };
  recoveryText = () => this.draft ? JSON.stringify(this.draft, null, 2) : '';
  suspend() {
    this.suspended = true;
    this.resetSummary();
  }
  constructor(private host: Host) {}
  get = () => this.view;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private publish(view: View) { this.view = view; this.listeners.forEach(fn => fn()); }
  private resetSummary() {
    this.generation++;
    this.pending = undefined;
    this.observedAt = undefined;
  }
  // Only the unfiltered summary is shared. Detail, queue and stop confirmation
  // requests must always go directly to the host.
  readSummary = (id: string) => {
    this.check(id);
    if (this.pending) return this.pending;
    const generation = this.generation;
    const pending = this.host.call(id)<{runs?:Run[]; run?:Run}>('test.run.snapshot').then(result => {
      if (generation !== this.generation) throw Error('运行摘要已过期。');
      const {runs} = readRunSnapshot(result);
      this.observedAt = Date.now();
      this.observe(runs);
      return result;
    }).finally(() => {
      if (this.pending === pending) this.pending = undefined;
    });
    this.pending = pending;
    return pending;
  };
  needsFallback(id: string, active: boolean) {
    return !this.suspended && !!id && id === this.modelId && !this.pending &&
      (active || this.policy() === 'auto') && (this.observedAt === undefined || Date.now() - this.observedAt >= 1800);
  }
  select(id: string) {
    const resuming = this.suspended;
    this.suspended = false;
    if (id === this.modelId) {
      if (resuming && id && this.policy() === 'auto') void this.readSummary(id).catch(() => {});
      return;
    }
    this.draft = undefined;
    this.resetSummary();
    this.modelId = id;
    this.since = Date.now();
    let policy: ReportPolicy = 'preview';
    try {
      const saved = localStorage.getItem(setting(id));
      if (saved === 'manual' || saved === 'auto') policy = saved;
    } catch { /* Storage is optional in an embedded WebView. */ }
    this.publish({policy,serial:this.view.serial + 1});
  }
  policy = () => this.view.policy;
  setPolicy = (policy: ReportPolicy) => {
    if (this.suspended || policy === this.policy()) return;
    this.since = Date.now();
    this.publish({...this.view,policy});
    try { localStorage.setItem(setting(this.modelId),policy); } catch { /* Keep the session choice. */ }
  };
  observe = (runs: Run[]) => {
    if (this.suspended || this.policy() !== 'auto') return;
    const id = this.modelId;
    for (const run of runs) {
      if (isLive(run.status) || !run.finishedAtUtc || !(Date.parse(String(run.finishedAtUtc)) >= this.since)) continue;
      // A failed early read would consume the one-shot report key before recovery.
      if (run.archiveStatus && run.archiveStatus !== 'ARCHIVED') continue;
      this.enqueue('testing',run.runId,() => readReportRun(this.host.call(id),id,run.runId),run.publicationRevision);
    }
  };
  private enqueue(kind:string,runId:string,read:()=>Promise<ReportRun>, revision?: number) {
    const id = this.modelId;
    const key = JSON.stringify([id,kind,runId,revision]);
    if (this.seen.has(key)) return;
    this.seen.add(key);
    let writing = false;
    this.jobs = this.jobs.then(async () => {
      this.check(id);
      const run = await read();
      this.check(id);
      const input = await prepareReport({runs:[run],filename:automaticFilename(run)},this.renderPlot);
      this.check(id);
      writing = true;
      const receipt = await this.save(input);
      const missing = input.runs.flatMap(r => r.items).filter(item => item.selected && item.warning).length;
      this.host.notify(id,['报告已保存至 ' + reportFolder(receipt.path), missing ? missing + ' 项绘图提示，详见报告' : '', ...receipt.warnings ?? []].filter(Boolean).join(' · '));
    }).catch(e => {
      // A future snapshot may retry a paused read, never an uncertain write.
      if (this.suspended && !writing) { this.seen.delete(key); return; }
      this.host.notify(id,'自动报告未生成，可从档案重试。' + message(e),true);
    });
  }
  private check(id:string) {
    if (this.suspended) throw new Error('报告窗口已暂停，请等待重新连接。');
    if (!id || id !== this.modelId) throw new Error('当前型号已切换，请重新打开报告。');
  }
  renderPlot: RenderReportPlot = (run,item) => { this.check(run.modelId); return this.host.renderPlot(run,item); };
  save = async (input: ReportExport) => {
    const id = this.modelId;
    this.check(id);
    for (const run of input.runs) this.check(run.modelId);
    return exportReport(this.host.call(id),input);
  };
  open = (runs:ReportRun[],automatic = false) => {
    if (!runs.length) return;
    const id = this.modelId;
    for (const run of runs) this.check(run.modelId);
    if (automatic) {
      if (this.policy() === 'auto') for (const run of runs) this.enqueue(run.kind,run.runId,async()=>run);
      return;
    }
    this.draft = undefined;
    const serial = this.view.serial + 1;
    this.publish({policy:this.policy(),runs,serial});
    this.host.show();
    void this.host.call(id)<Locations>('test.report.locations').then(locations => {
      if (this.view.serial === serial) this.publish({...this.view,locations});
    }).catch(e => this.host.notify(id,message(e),true));
  };
  openRecords = async (ids: string[]) => {
    const id = this.modelId;
    const runs = [];
    for (const runId of ids) {
      this.check(id);
      runs.push(await readReportRun(this.host.call(id),id,runId));
    }
    this.open(runs);
  };
  close = () => {
    if (this.suspended) return;
    this.draft = undefined;
    this.publish({policy:this.policy(),serial:this.view.serial + 1});
  };
  dispose() { this.select(''); }
}
