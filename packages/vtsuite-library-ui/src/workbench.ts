import type { ComponentType } from 'react';
import type { EventPanelProps } from '../../vtsuite-events/src/client.js';
import type { LibraryController } from './client.js';
export interface VTSuiteWorkbench {
  monitoring?: { add(definitions: Record<string, any>[]): void };
  telemetrySelection?: {
    definitions(): Record<string, any>[];
    browse(request: { max: number; ids: string[]; completed(definitions: Record<string, any>[]): void; cancelled(): void }): void;
  };
  library: LibraryController;
  telemetryResource?: (action: 'load' | 'edit' | 'sources' | 'export' | 'add-source', resourceId: string, name?: string) => void;
  /** Shared model-scoped event view for professional workspaces. */
  EventLog: ComponentType<Omit<EventPanelProps, 'request' | 'onPickDirectory'>>;
}
declare module '@deepseek-ai/cordis' { interface Context { vtsuiteWorkbench: VTSuiteWorkbench } }
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** Declared once by SharedSidebar. Optional professional UI panes fill it. */
    'vtsuite.model-resource-actions': { kind: 'list'; scope: 'root' };
    'vtsuite.explorer': { kind: 'list'; scope: 'root'; owner: { active: boolean } };
  }
}
