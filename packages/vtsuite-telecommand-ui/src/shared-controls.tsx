import React, { useSyncExternalStore } from 'react';
import { currentFirmware } from './firmware-label.js';
import type { TcState } from './controller.js';
import { TelecommandController } from './controller.js';

export function useCurrentFirmware({ library }: TelecommandController, state: TcState) {
  const sources = useSyncExternalStore(library.subscribe, () => library.getSnapshot().sources);
  return React.useMemo(() => currentFirmware(sources, state), [sources, state.modelId, state.firmwareId, state.firmwareInfo]);
}

export function ResourceButton({ controller, resourceType, action, children }: { controller: TelecommandController; resourceType: 'protocol' | 'bin' | 'firmware'; action: string; children: React.ReactNode }) {
  return <button disabled={!controller.getSnapshot().modelId || !!controller.getSnapshot().busy} onClick={() => controller.patch(resourceType === 'bin' && action === 'import' ? { modal: { kind: 'import-bin-choice' } } : { modal: { kind: 'resource', resourceType, action, path: '', candidates: [], registration: false, returnMode: controller.getSnapshot().mode } })}>{children}</button>;
}
