import { isLive, type Run, type Call } from './model.js';

const terminal = new Set(['PASS', 'FAIL', 'STOPPED', 'ABORTED', 'COMPLETED', 'TIMEOUT', 'ERROR']);
export const isTerminal = (status: string) => terminal.has(status);

export function queueDecision(run: Run | undefined, stopOnFail: boolean) {
  if (!run || !isTerminal(run.status)) return 'wait';
  if (run.failureCode === 'STATE_UNCERTAIN') return 'uncertain';
  if (run.status === 'STOPPED' || run.status === 'ABORTED') return 'stopped';
  return stopOnFail && run.status !== 'PASS' ? 'failed' : 'advance';
}

type Stop = { target: Run; message: string };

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
  reconcile(runs: Run[]) {
    for (const [id, { target }] of this.pending) {
      const current = runs.find(run => run.runId === id);
      if (current && isTerminal(current.status)) this.update(id);
      else if (!current) runs = [...runs, target];
      else if (!isLive(current.status)) runs = runs.map(run => run.runId === id ? target : run);
    }
    return runs;
  }
  async request(target: Run, call: Call): Promise<Run | undefined> {
    const { runId, mode } = target;
    if (!isLive(target.status) || this.pending.has(runId)) return;
    this.update(runId, { target, message: '停止请求中…' });
    try {
      const reply = await call<{run?: Run; stopPending?: boolean; runId?: string}>(
        mode === 'EXECUTE' ? 'test.execute.stop' : 'test.judge.stop',
        mode === 'EXECUTE' ? { runId, acceptPending: true } : { runId });
      if (!this.pending.has(runId)) return;
      if (reply.stopPending && reply.runId === runId && mode === 'EXECUTE') {
        this.update(runId, { target, message: '停止已受理，等待当前指令结束' });
        return;
      }
      if (reply.run?.runId !== runId || reply.run.mode !== mode) throw Error('停止回执与当前任务不一致。');
      if (!isTerminal(reply.run.status)) {
        this.update(runId, { target, message: '等待运行结束确认…' });
        return;
      }
      this.update(runId);
      return reply.run;
    } catch (error) {
      if (!this.pending.has(runId)) return;
      this.update(runId);
      throw error;
    }
  }
}
