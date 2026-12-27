import type { TelemetryBrowseRequest, VTSuiteWorkbench } from '../../vtsuite-library-ui/src/workbench.js';
import type { TestingController } from './controller.js';
import type { Json } from './model.js';

type Target = Pick<ReturnType<TestingController['getSnapshot']>, 'modelId' | 'phase' | 'draft' | 'authorStepId' | 'authorEntry' | 'showMonitor'>;

// A panel switch can unmount the row editor. Keep the originating draft and
// step as the authority, and never write into a subsequently opened draft.
export function authoringSelection(origin: Target, current: () => Target, apply: (rows: Json[]) => void,
  restore: () => void, max: number, title: string): TelemetryBrowseRequest {
  let closed = false;
  const finish = (rows?: Json[], returnToEditor = true) => {
    if (closed) return;
    closed = true;
    const live = current();
    if (live.modelId !== origin.modelId || live.phase !== origin.phase || live.draft !== origin.draft ||
        live.authorEntry !== origin.authorEntry || live.authorStepId !== origin.authorStepId) return;
    try {
      if (rows?.length && (!max || rows.length <= max)) apply(rows);
    } finally {
      if (returnToEditor) restore();
    }
  };
  return { max, ids: [], title, completed: finish, cancelled: restore => finish(undefined, restore) };
}

// A criterion may explicitly clear its operands. Cancellation must instead
// release the nested editor without changing its draft, even on a panel switch.
export function processRuleBrowser(origin: Target, current: () => Target,
  telemetry: VTSuiteWorkbench['telemetrySelection'], restore: () => void) {
  return (max: number, ids: string[], done: (rows: Json[] | null) => void, title?: string) => {
    if (!telemetry || (!telemetry.remote && !telemetry.definitions(origin.modelId).length)) {
      done(null);
      return '请先在遥测显示中加载协议。';
    }
    let closed = false;
    const finish = (rows: Json[] | null, returnToEditor = true) => {
      if (closed) return;
      closed = true;
      const live = current();
      const active = live.modelId === origin.modelId && live.draft === origin.draft &&
        live.authorEntry === origin.authorEntry && live.phase === origin.phase && live.showMonitor === origin.showMonitor;
      try {
        done(active && rows && (!max || rows.length <= max) ? rows : null);
      } finally {
        // Re-entering the author phase would remount the rule and discard the open criterion.
        if (active && returnToEditor) restore();
      }
    };
    const error = telemetry.browse({
      max, ids, title: title ?? '选择过程判读遥测', allowEmpty: !title,
      completed: finish, cancelled: restore => finish(null, restore),
    });
    if (error) finish(null, false);
    return error;
  };
}
