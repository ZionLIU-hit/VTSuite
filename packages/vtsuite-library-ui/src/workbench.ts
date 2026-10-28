import type { LibraryController } from './client.js';
export interface VTSuiteWorkbench { library: LibraryController }
declare module '@deepseek-ai/cordis' { interface Context { vtsuiteWorkbench: VTSuiteWorkbench } }
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** Declared once by SharedSidebar. Optional professional UI panes fill it. */
    'vtsuite.explorer': { kind: 'list'; scope: 'root'; owner: { active: boolean } };
  }
}
