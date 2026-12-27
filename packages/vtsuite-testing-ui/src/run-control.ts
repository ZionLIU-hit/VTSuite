import { isLive, type Run, type Call } from './model.js';

const terminal = new Set(['PASS', 'FAIL', 'INCOMPLETE', 'STOPPED', 'ABORTED', 'COMPLETED', 'TIMEOUT', 'ERROR']);
export const isTerminal = (status: string) => terminal.has(status);

export function queueDecision(run: Run | undefined, stopOnFail: boolean) {
  if (!run || !isTerminal(run.status)) return 'wait';
  if (run.failureCode === 'STATE_UNCERTAIN') return 'uncertain';
  if (run.status === 'STOPPED' || run.status === 'ABORTED') return 'stopped';
  return stopOnFail && run.status !== 'PASS' ? 'failed' : 'advance';
}

const missingLimit = 3;
type Stop = { target: Run; message: string; missing: number; request: symbol; retryable?: boolean };
export const needsStopReview = (stop: Stop) => stop.missing >= missingLimit;

// Only a complete run list can provide negative evidence. Legacy single-run
// responses can still provide a positive terminal result for their own id.
type Snapshot = { runs?: Run[]; run?: Run };
export function readRunSnapshot(result: Snapshot) {
  const complete = Array.isArray(result.runs);
  const runs = result.runs ?? (result.run ? [result.run] : undefined);
  if (!Array.isArray(runs) || runs.some(run => !run?.runId || !run.status || !['JUDGE', 'EXECUTE'].includes(run.mode)))
    throw Error('运行快照不完整，无法核实停止状态。');
  return { runs, complete };
}

// One store per model. Acknowledging receipt of a stop is not a terminal result.
// The original request can also finish after polling has already observed the end.
export class RunStops {
  private pending = new Map<string, Stop>();
  private listeners = new Set<() => void>();
  getSnapshot = (): ReadonlyMap<string, Stop> => this.pending;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private update(id: string, stop?: Stop) {
    this.pending = new Map(this.pending);
    if (stop) this.pending.set(id, stop);
    else this.pending.delete(id);
    for (const notify of this.listeners) notify();
  }
  reconcile(runs: Run[], complete = true) {
    for (const [id, stop] of this.pending) {
      const { target } = stop;
      const current = runs.find(run => run.runId === id);
      if (current) {
        if (current.mode === target.mode && isTerminal(current.status)) this.update(id);
        else {
          if (stop.missing) this.update(id, { ...stop, missing: 0 });
          if (current.mode !== target.mode || !isLive(current.status))
            runs = runs.map(run => run.runId === id ? target : run);
        }
        continue;
      }
      const missing = Math.min(missingLimit, stop.missing + Number(complete));
      if (missing !== stop.missing) this.update(id, { ...stop, missing });
      if (missing < missingLimit) runs = [...runs, target];
    }
    return runs;
  }
  // Explicit operator acknowledgement only. A successful read does not imply
  // the command failed or succeeded, and must never cause a replay.
  async confirmMissing(id: string, call: Call) {
    const stop = this.pending.get(id);
    if (!stop || !needsStopReview(stop)) throw Error('任务状态已变化，请重新核实。');
    const { runs, complete } = readRunSnapshot(await call<Snapshot>('test.run.snapshot'));
    if (!complete || this.pending.get(id) !== stop)
      throw Error('未取得一致的完整快照，请重新核实。');
    const current = runs.find(run => run.runId === id);
    if (current && (current.mode !== stop.target.mode || !isTerminal(current.status))) {
      this.update(id, { ...stop, missing: 0 });
      throw Error('任务已重新出现，尚未确认结束，请继续核实停止状态。');
    }
    this.update(id);
    return runs;
  }
  canRequest(target: Run) {
    const stop = this.pending.get(target.runId);
    return isLive(target.status) && (!stop || (stop.target.mode === target.mode && !!stop.retryable && !stop.missing));
  }
  async request(target: Run, call: Call): Promise<Run | undefined> {
    const { runId, mode } = target;
    if (!this.canRequest(target)) return;
    const request = Symbol(runId);
    this.update(runId, { target, message: '停止请求中…', missing: 0, request });
    try {
      const reply = await call<{run?: Run; stopPending?: boolean; runId?: string}>(
        mode === 'EXECUTE' ? 'test.execute.stop' : 'test.judge.stop',
        mode === 'EXECUTE' ? { runId, acceptPending: true } : { runId });
      const stop = this.pending.get(runId);
      if (stop?.request !== request) return;
      if (reply.stopPending && reply.runId === runId && mode === 'EXECUTE') {
        this.update(runId, { ...stop, message: '停止已受理，等待当前指令结束' });
        return;
      }
      if (reply.run?.runId !== runId || reply.run.mode !== mode) throw Error('停止回执与当前任务不一致。');
      if (!isTerminal(reply.run.status)) {
        this.update(runId, { ...stop, message: '等待运行结束确认…' });
        return;
      }
      this.update(runId);
      return reply.run;
    } catch (error) {
      const stop = this.pending.get(runId);
      if (stop?.request !== request) return;
      // An unavailable or mismatched receipt does not prove the run ended.
      // Permit only an explicit retry of this stop, never a fresh launch.
      this.update(runId, { ...stop, retryable: true, message: '停止回执未确认，请核实状态或手动重试停止。' });
      throw error;
    }
  }
}
