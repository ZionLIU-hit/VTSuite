import React from 'react';
import { TelecommandController } from './controller.js';

export function ResourceButton({ controller, resourceType, action, children }: { controller: TelecommandController; resourceType: 'protocol' | 'bin' | 'firmware'; action: string; children: React.ReactNode }) {
  return <button disabled={!controller.getSnapshot().modelId || !!controller.getSnapshot().busy} onClick={() => controller.patch(resourceType === 'bin' && action === 'import' ? { modal: { kind: 'import-bin-choice' } } : { modal: { kind: 'resource', resourceType, action, path: '', candidates: [], registration: false, returnMode: controller.getSnapshot().mode } })}>{children}</button>;
}
