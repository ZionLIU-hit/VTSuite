import { createHmac, randomBytes } from 'node:crypto';
import path from 'node:path';

/** Test/debug only. Supply the resolved catalog and the revision of the
 * snapshot in use. This hook never resolves a catalog or reads a file. */
export interface RuntimeObservationOptions {
  host: string;
  profileDirectory: string;
  catalogPath: string;
  catalogSource: 'configured' | 'canonical' | 'desktop' | 'web' | 'legacy';
  resourceRevision?: () => string | undefined;
  now?: () => number;
  onSample(sample: RuntimeRpcSample): void;
}

export interface RuntimeRpcSample {
  hostPid: number;
  hostKey: string;
  profileKey: string;
  profileDirectoryKey: string;
  stateDirectoryKey: string;
  catalogKey: string;
  catalogSource: RuntimeObservationOptions['catalogSource'] | 'unknown';
  modelKey?: string;
  modelRootKey?: string;
  resourceRevisionKey?: string;
  runtimePid?: number;
  runtimeGeneration: number;
  receiverEpoch?: string;
  streamEpochKey?: string;
  method: string;
  requestKey: string;
  requestBytes: number;
  responseBytes: number;
  latencyMs: number;
  /** In-flight Host RPCs at dispatch, including this request. */
  queueDepth: number;
  outcome: 'ok' | 'error' | 'cancelled' | 'timeout';
}

// Correlate within one host process only. Never reuse an IPC credential.
let salt: Buffer | undefined;
const monotonicNow = () => performance.now();
function key(value: string) {
  return createHmac('sha256', salt ??= randomBytes(32)).update(value).digest('hex').slice(0, 32);
}
function pathKey(value: string) {
  const normalized = path.resolve(value);
  return key(process.platform === 'win32' ? normalized.toLowerCase() : normalized);
}

export class RuntimeObserver {
  generation = 0;
  constructor(private readonly options: RuntimeObservationOptions, private readonly stateDirectory: string) {}

  begin(request: string, requestBytes: number, queueDepth: number, profileId: string, runtimePid?: number) {
    try {
      const { now = monotonicNow, resourceRevision, onSample, host, profileDirectory,
        catalogPath, catalogSource } = this.options;
      const start = now();
      // Read the already encoded data, never re-invoke user getters or toJSON.
      const { method, params } = JSON.parse(request);
      const { deadlineUtcMs, token, operatorProof, bindingMessage, ...input } = params;
      const model = input.scope?.modelId ?? input.modelId;
      const root = input.scope?.rootPath;
      const revision = resourceRevision?.() ?? input.resourceRevision ?? input.scope?.sourceRevision ?? input.sourceRevision;
      const sample: RuntimeRpcSample = {
        hostPid: process.pid, hostKey: key(host), profileKey: key(profileId),
        profileDirectoryKey: pathKey(profileDirectory), stateDirectoryKey: pathKey(this.stateDirectory),
        catalogKey: pathKey(catalogPath),
        catalogSource: ['configured', 'canonical', 'desktop', 'web', 'legacy'].includes(catalogSource) ? catalogSource : 'unknown',
        modelKey: typeof model === 'string' ? key(model) : undefined,
        modelRootKey: typeof root === 'string' ? pathKey(root) : undefined,
        resourceRevisionKey: typeof revision === 'string' ? key(revision) : undefined,
        runtimePid, runtimeGeneration: this.generation,
        method: typeof method === 'string' && /^(runtime|tm|tc|test|event)(\.[a-zA-Z][a-zA-Z0-9]{0,31}){1,6}$/.test(method) ? method : 'unknown',
        requestKey: key(JSON.stringify([method, input])), requestBytes, responseBytes: 0,
        queueDepth, latencyMs: 0, outcome: 'ok',
      };
      return {
        sample,
        finish(result?: Record<string, unknown>, error?: { code?: string }) {
          sample.latencyMs = Math.max(0, now() - start);
          if (error) sample.outcome = error.code === 'REQUEST_TIMEOUT' ? 'timeout' :
            error.code === 'REQUEST_CANCELLED' ? 'cancelled' : 'error';
          const epoch = result?.receiverEpoch;
          if (typeof epoch === 'string' && /^\d{1,20}$/.test(epoch)) sample.receiverEpoch = epoch;
          if (typeof result?.streamEpoch === 'string') sample.streamEpochKey = key(result.streamEpoch);
          return onSample(sample);
        },
      };
    } catch { return undefined; } // Broken diagnostics must never block a call.
  }
}
