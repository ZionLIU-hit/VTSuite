import { RuntimeFailure } from '../../vtsuite-runtime-host/src/failure.js';
import type { WindowManager } from '../../vtsuite-library-ui/src/window-manager.js';

type WindowContext = { windowId: string; clientId: string; backendInstanceId: string; modelRevision: number };

/** Local to the UI Gateway. Do not forward browser context into a command binding. */
type Manager = Pick<WindowManager, 'getSharedState' | 'isOwner'> | undefined;

export function checkSendOwner(manager: Manager, modelId: unknown, context: unknown) {
  checkOwner(manager, modelId, context, 'vtsuite-telecommand');
}

export function checkTestingReader(manager: Manager, modelId: unknown, context: unknown) {
  checkOwner(manager, modelId, context, 'vtsuite-testing');
}

function checkOwner(manager: Manager, modelId: unknown, context: unknown, panel: 'vtsuite-telecommand' | 'vtsuite-testing') {
  const identity = context as Partial<WindowContext> | null;
  if (!manager || !identity || typeof identity.windowId !== 'string' || !identity.windowId ||
      typeof identity.clientId !== 'string' || !identity.clientId ||
      typeof identity.backendInstanceId !== 'string' || !identity.backendInstanceId ||
      !manager.isOwner(panel, identity.windowId, identity.backendInstanceId, identity.clientId))
    throw new RuntimeFailure('WINDOW_NOT_OWNER', panel === 'vtsuite-testing' ? '请在活动细则窗口重新读取。' : '当前窗口没有遥控操作权，请前往活动遥控窗口重新核对。');
  const shared = manager.getSharedState();
  if (shared.disposed || shared.backendInstanceId !== identity.backendInstanceId || !modelId || shared.activeModelId !== modelId || shared.modelRevision !== identity.modelRevision)
    throw new RuntimeFailure('WINDOW_MODEL_CHANGED', '活动型号已变化，请同步后重新核对指令。');
}
