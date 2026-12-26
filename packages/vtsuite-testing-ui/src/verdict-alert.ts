import { isLive, type Run } from './model.js';
import { uncertainSendMessage } from '../../vtsuite-events/src/presentation.js';

export function runFailureMessage(code: unknown) {
  if (code === 'STATE_UNCERTAIN') return uncertainSendMessage;
  if (code === 'VERDICT_STREAM_GAP') return '存在数据缺口，无法完成连续判读。';
}

export function runHasProblem(run: Run): boolean {
  if (run.monitorFailed || runFailureMessage(run.failureCode)) return true;
  if (['FAIL', 'ABORTED', 'TIMEOUT'].includes(run.status)) return true;
  if (Array.isArray(run.abnormals) && run.abnormals.some(a => !a.acknowledgements?.length)) return true;
  if (Array.isArray(run.steps) && run.steps.some(s => s.status === 'FAIL' || s.status === 'TIMEOUT')) return true;
  return false;
}

export function runIndicator(liveRuns: Run[], independentAlarm = false): { tone?: 'good' | 'bad'; label?: string } {
  const active = liveRuns.filter(r => isLive(r.status));
  if (independentAlarm || active.some(runHasProblem) || (liveRuns[0] && runHasProblem(liveRuns[0]))) {
    return { tone: 'bad', label: '运行监视异常 / 判读失败' };
  }
  if (active.length > 0) {
    return { tone: 'good', label: '测试细则执行中' };
  }
  return {};
}

export type SystemAlert = { title: string; message: string; icon?: 'Warning' | 'Error' };

export function createVerdictAlertTracker() {
  const seenByModel = new Map<string, Set<string>>();
  const seededModels = new Set<string>();

  function getSeen(modelId: string) {
    let seen = seenByModel.get(modelId);
    if (!seen) {
      seen = new Set<string>();
      seenByModel.set(modelId, seen);
    }
    return seen;
  }

  return {
    collect(modelId: string, runs: Run[]): SystemAlert | undefined {
      if (!modelId) return undefined;
      const seen = getSeen(modelId);
      const isSeed = !seededModels.has(modelId);
      const messages: string[] = [];

      for (const run of runs) {
        const runName = run.name || run.specificationId || run.runId;
        const issue = runFailureMessage(run.failureCode);
        let hasItemForRun = false;
        if (issue) {
          const key = `${run.runId}:failure:${run.failureCode}`;
          if (!isSeed && !seen.has(key)) messages.push(`「${runName}」${issue}`);
          seen.add(key);
          hasItemForRun = true;
        }

        if (Array.isArray(run.steps)) {
          run.steps.forEach((step, idx) => {
            if (step.status !== 'FAIL' && step.status !== 'TIMEOUT') return;
            const key = `${run.runId}:step:${step.stepId}:${step.status}`;
            if (seen.has(key)) return;
            seen.add(key);
            hasItemForRun = true;
            if (!isSeed && !issue) {
              messages.push(`「${runName}」第 ${idx + 1} 步「${step.name || step.stepId}」判读失败`);
            }
          });
        }

        if (Array.isArray(run.abnormals)) {
          for (const abnormal of run.abnormals) {
            if (abnormal.acknowledgements?.length) continue;
            const key = `${run.runId}:abnormal:${abnormal.abnormalId}`;
            if (seen.has(key)) continue;
            seen.add(key);
            hasItemForRun = true;
            if (!isSeed && !(issue && abnormal.code === run.failureCode)) {
              messages.push(`「${runName}」过程判读告警：${runFailureMessage(abnormal.code) || abnormal.message || abnormal.code || '判读异常'}`);
            }
          }
        }

        if (['FAIL', 'ABORTED', 'TIMEOUT'].includes(run.status) || run.monitorFailed) {
          const key = `${run.runId}:run:${run.status}:${!!run.monitorFailed}`;
          if (!seen.has(key)) {
            seen.add(key);
            if (!isSeed && !hasItemForRun) {
              messages.push(`「${runName}」执行失败或判读未通过`);
            }
          }
        }
      }

      if (isSeed) {
        seededModels.add(modelId);
        return undefined;
      }
      if (!messages.length) return undefined;
      const body = messages.slice(0, 6).join('\n')
        + (messages.length > 6 ? `\n…另有 ${messages.length - 6} 项异常` : '');
      return { title: 'VTSuite 判读失败告警', message: body, icon: 'Warning' };
    },
  };
}
