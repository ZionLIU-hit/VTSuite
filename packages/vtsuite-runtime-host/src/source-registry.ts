import { createHash } from 'node:crypto';
import { RuntimeFailure } from './failure.js';

type Args = Record<string, unknown>;
type Registration = { digest: string; reference: Promise<string>; actors: Map<string, Promise<string>> };
type Write = (args: Args) => Promise<Args>;

// One cache per authenticated transport. Register immutable rows in order, never
// retry the business operation, and never reuse references after reconnection.
export class SourceRegistry {
  private registrations = new Map<string, Registration>();

  private latest = new Map<string, { serial: number; digest: string }>();

  async compact(args: Args, write: Write): Promise<Args> {
    const scope = args.scope as Args;
    const { sources, sourceRef: _ignored, ...binding } = scope;
    if (!Array.isArray(sources) || typeof scope.modelId !== 'string' || scope.modelId !== args.modelId)
      throw new RuntimeFailure('MODEL_SCOPE_DENIED', '来源表与当前型号不匹配。');
    const modelId = scope.modelId;
    const serial = Number(scope.accessSerial ?? 0);
    const previous = this.registrations.get(modelId);
    const { actor, rootPath, workspaceId } = binding;
    const digest = createHash('sha256').update(JSON.stringify([modelId, rootPath, workspaceId, sources])).digest('hex');
    const actorId = JSON.stringify(actor ?? null);
    const latest = this.latest.get(modelId);
    if (latest && serial && latest.serial > serial && latest.digest !== digest)
      throw new RuntimeFailure('SCOPE_EXPIRED', '来源表已更新，请刷新后重试。');
    this.latest.set(modelId, { serial: Math.max(serial, latest?.serial ?? 0), digest });
    const base = { modelId, rootPath, workspaceId, actor, revision: digest };
    const reference = (res: Args) => {
      if (typeof res.sourceRef !== 'string' || !res.sourceRef || res.count !== sources.length)
        throw new RuntimeFailure('SCOPE_INVALID', '来源表登记回执不完整。');
      return res.sourceRef;
    };
    let current = previous;
    if (!current || current.digest !== digest) {
      const upload = async () => {
        let offset = 0, rows: unknown[] = [], size = 0;
        const flush = async (last: boolean) => {
          const res = await write({ ...base, offset, rows, last });
          offset += rows.length;
          rows = []; size = 0;
          return res;
        };
        for (const source of sources) {
          const bytes = Buffer.byteLength(JSON.stringify(source)) + 1;
          if (rows.length && (size + bytes > 384 * 1024 || rows.length >= 1024)) await flush(false);
          size += bytes;
          rows.push(source);
        }
        return reference(await flush(true));
      };
      // An interrupted upload is never published. A successor starts at offset zero.
      current = { digest, actors: new Map(), reference: previous ? previous.reference.then(upload, upload) : upload() };
      current.actors.set(actorId, current.reference);
      this.registrations.set(modelId, current);
      const entry = current;
      void current.reference.catch(() => {
        if (this.registrations.get(modelId) === entry) this.registrations.delete(modelId);
      });
    }
    let bindingRef = current.actors.get(actorId);
    if (!bindingRef) {
      const entry = current;
      bindingRef = entry.reference.then(async () => reference(await write({ ...base, bind: true })));
      entry.actors.set(actorId, bindingRef);
      void bindingRef.catch(() => entry.actors.delete(actorId));
    }
    const sourceRef = await bindingRef;
    if (this.registrations.get(modelId) !== current)
      throw new RuntimeFailure('SCOPE_EXPIRED', '授权范围已变化，请重新核对。');
    return { ...args, scope: { ...binding, sourceRef, sourceRevision: digest } };
  }
}
