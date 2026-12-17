import { RuntimeFailure } from '../../vtsuite-runtime-host/src/failure.js';
import type { WindowManager } from '../../vtsuite-library-ui/src/window-manager.js';

type WindowContext = { windowId: string; clientId: string; backendInstanceId: string; modelRevision: number };

/** Local to the UI Gateway. Do not forward browser context into a command binding. */
export function checkSendOwner(manager: Pick<WindowManager, 'getSharedState' | 'isOwner'> | undefined,
  modelId: unknown, context: unknown) {
  const identity = context as Partial<WindowContext> | null;
  if (!manager || !identity || typeof identity.windowId !== 'string' || !identity.windowId ||
      typeof identity.clientId !== 'string' || !identity.clientId ||
      typeof identity.backendInstanceId !== 'string' || !identity.backendInstanceId ||
      !manager.isOwner('vtsuite-telecommand', identity.windowId, identity.backendInstanceId, identity.clientId))
    throw new RuntimeFailure('WINDOW_NOT_OWNER', '当前窗口没有遥控操作权，请前往活动遥控窗口重新核对。');
  const shared = manager.getSharedState();
  if (shared.disposed || shared.backendInstanceId !== identity.backendInstanceId || !modelId || shared.activeModelId !== modelId || shared.modelRevision !== identity.modelRevision)
    throw new RuntimeFailure('WINDOW_MODEL_CHANGED', '活动型号已变化，请同步后重新核对指令。');
}
