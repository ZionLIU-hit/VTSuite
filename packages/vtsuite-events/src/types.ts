export interface VTSuiteEvent {
  eventId: string; seq: number; timestampUtc: string; modelId: string;
  source: string; type: string; status: string; severity: 'info' | 'warning' | 'error'; summary: string;
  requestId?: string; runId?: string; stepId?: string; resourceRef?: unknown; target?: unknown; detailsDeferred?: boolean; details?: Record<string, unknown>;
}
export interface EventResult { status: string; code?: string; message?: string; events?: VTSuiteEvent[]; event?: VTSuiteEvent; cursor?: number; hasMore?: boolean; path?: string; count?: number; [key: string]: unknown }
export interface EventExportDestination { sourceId: string; relativePath: string; path: string; displayName: string }
export type EventRequest = (operation: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<EventResult>;
