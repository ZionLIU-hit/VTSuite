import type { ComponentType } from 'react';
import type { ReportVariable } from './report-types.js';
import type { EventPanelProps } from '../../vtsuite-events/src/client.js';
import type { LibraryController } from './client.js';
export interface TelemetryBrowseRequest {
  max: number;
  ids: string[];
  initial?: Record<string, unknown>[];
  // A report may outlive the loaded protocol. Only transfer references to the
  // telemetry owner, which combines them with its local definitions for this pick.
  comparison?: { archived: ReportVariable[]; excluded: ReportVariable[] };
  title?: string;
  allowEmpty?: boolean;
  completed(definitions: Record<string, any>[]): void;
  cancelled(restore?: boolean): void;
}

export interface VTSuiteWorkbench {
  disabled?: ReadonlySet<string>;
  links?: Pick<VTSuiteWorkbench, 'testing' | 'monitoring' | 'monitoringReport' | 'autoReportEnabled' | 'history' | 'telemetrySelection' | 'telemetryResource' | 'telecommandResource'>;
  report?: import('./report-types.js').ReportBridge;
  renderReportPlot?: import('./report-types.js').RenderReportPlot;
  autoReportEnabled?(): Promise<boolean>;
  monitoringReport?(modelId: string, profileId: string, sessionId: string, automatic: boolean): Promise<void>;
  monitoring?: {
    add(definitions: Record<string, any>[]): void;
    observe?(modelId: string, runtime: Record<string, any>): void;
  };
  history?: {
    append(references: { telemetryId: string; sourceId: string; packetId: string; sourceName?: string; packetName?: string; name?: string; variableName?: string; unit?: string }[]): void;
    fromEvent(event: Record<string, unknown>): void;
  };
  telemetrySelection?: {
    remote?: boolean;
    subscribe?(listener: () => void): () => void;
    definitions(modelId?: string): Record<string, any>[];
    search?: ((query: string) => Promise<Record<string, any>[]>) & {
      remember?(definition: Record<string, any>): void;
    };
    historyContext?(): Promise<{ protocolHash: string; variables: Record<string, unknown>[] }>;
    beginHistoryReplay?(): HistoryReplayDisplaySession;
    browse(request: TelemetryBrowseRequest): string | void;
  };
  library: LibraryController;
  telemetryResource?: (action: 'load' | 'edit' | 'import' | 'sources' | 'export' | 'add-source' | 'new-protocol' | 'open-import', resourceId: string, name?: string) => void;
  telecommandSelection?: {
    subscribe(listener: () => void): () => void;
    getSnapshot(): {
      modelId: string; protocol?: { resourceId?: string; version?: string; file?: { name?: string } };
      bins: { resourceId?: string }[]; binTotal: number; catalogRevision?: number;
    };
  };
  telecommandResource?: (action: 'edit' | 'copy' | 'create' | 'import', resourceId: string, name?: string) => void;
  /** Shared model-scoped event view for professional workspaces. */
  EventLog: ComponentType<Omit<EventPanelProps, 'request' | 'onPickDirectory'>>;
}

export interface HistoryReplayValue {
  variableId?: string;
  telemetryId: string;
  sourceId?: string;
  referenceSourceId?: string;
  packetId?: string;
  name?: string;
  unit?: string;
  timeNs: string;
  rawValue?: string;
  engineeringValue?: string | number;
  displayValue?: string;
  quality: string | number;
  stale?: boolean;
  hasData?: boolean;
}

export interface HistoryReplayPosition {
  timeNs: string;
  timelineId?: string;
  values: HistoryReplayValue[];
  gaps?: Record<string, unknown>[];
  provenance?: Record<string, unknown>;
}

export interface HistoryReplayDisplaySession {
  apply(position: HistoryReplayPosition): boolean;
  appliedValueCount?(): number;
  restore(): Promise<HistoryReplayRestoreResult>;
}

export interface HistoryReplayRestoreResult {
  liveRestored: boolean;
  reason?: string;
  refreshedReferences: number;
  dataReferences: number;
  noDataReferences: number;
}
declare module '@deepseek-ai/cordis' { interface Context { vtsuiteWorkbench: VTSuiteWorkbench } }
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** Declared once by SharedSidebar. Optional professional UI panes fill it. */
    'vtsuite.model-file-create': { kind: 'list'; scope: 'root' };
    'vtsuite.model-file-import': { kind: 'list'; scope: 'root' };
    'vtsuite.explorer': { kind: 'list'; scope: 'root'; owner: { active: boolean } };
  }
}
