import type { TelemetryBrowseRequest } from '../../vtsuite-library-ui/src/workbench.js';
import type { TestingController } from './controller.js';
import type { Json } from './model.js';

type Target = Pick<ReturnType<TestingController['getSnapshot']>, 'modelId' | 'phase' | 'draft' | 'authorStepId'>;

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
        live.authorStepId !== origin.authorStepId) return;
    try {
      if (rows?.length && (!max || rows.length <= max)) apply(rows);
    } finally {
      if (returnToEditor) restore();
    }
  };
  return { max, ids: [], title, completed: finish, cancelled: restore => finish(undefined, restore) };
}
