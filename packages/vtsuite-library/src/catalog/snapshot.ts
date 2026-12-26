import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { isRecordingSidecar, sourceResourceKind } from '../resource-kinds.js';
import { sourceRoot, type ResourceSearchService } from '../search/resources.js';
import type { TelemetryDocumentKinds } from '../telemetry-document-kind.js';
import { checkSignal, errorResult, fail, type Catalog, type Source } from '../types.js';
import type { CatalogService } from './catalog.js';

export async function sourceStatus(source: Source, signal: AbortSignal) {
  const row = { ...source, sourceId: source.id, path: source.absolutePath, resourceKind: sourceResourceKind(source) };
  try {
    const root = await sourceRoot(source, signal);
    return { root, row: { ...row, exists: true, status: 'OK' } };
  } catch (error) {
    checkSignal(signal);
    return { root: undefined, row: { ...row, exists: false, ...errorResult(error) } };
  }
}

// Work in bounded batches even for models with thousands of registered files.
async function batches<T, R>(rows: T[], map: (item: T) => Promise<R>): Promise<R[]> {
  const result: R[] = [];
  for (let offset = 0; offset < rows.length; offset += 16)
    result.push(...await Promise.all(rows.slice(offset, offset + 16).map(item => map(item))));
  return result;
}

async function fingerprint(sources: Source[], signal: AbortSignal) {
  const keys = await batches(sources, async s => {
    checkSignal(signal);
    try {
      const info = await lstat(s.absolutePath, { bigint: true });
      return [s.id, info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(':');
    } catch (e) { return s.id + ':' + (e as NodeJS.ErrnoException).code; }
  });
  return createHash('sha256').update(keys.join('\n')).digest('hex');
}

/** Display-only projection. Never authorize a read, write or command from this cache. */
export class LibrarySnapshots {
  private cached?: { revision: string; data: Catalog; fingerprint: string; probed: number; scanned: number;
    view: Awaited<ReturnType<LibrarySnapshots['project']>> };
  constructor(private catalog: CatalogService, private search: ResourceSearchService,
    private classifier: TelemetryDocumentKinds, private now: () => number = () => performance.now()) {}

  private async project(data: Catalog, signal: AbortSignal) {
    const counts = new Map<string, number>();
    for (const s of data.sources) counts.set(s.modelId, (counts.get(s.modelId) ?? 0) + 1);
    const models = await batches(data.models, async model => {
      const result = await this.search.search({ query: '', modelId: model.id, limit: 1 }, signal, data);
      return { ...model, modelId: model.id, sourceCount: counts.get(model.id) ?? 0,
        hasFiles: result.results.length > 0, contentUnknown: result.reasons.some(reason => reason !== 'MAX_RESULTS') };
    });
    const visible = data.sources.filter(s => !isRecordingSidecar(path.basename(s.absolutePath), s.type === 'directory'));
    const sources = await batches(visible, async s => {
      const { row, root } = await sourceStatus(s, signal);
      if (!root || row.type !== 'file' || row.resourceKind !== 'tm_protocol') return row;
      const doc = await this.classifier.inspect(root);
      return doc ? { ...row, telemetryKind: doc.kind, telemetryName: doc.name, documentType: doc.documentType,
        documentValid: doc.valid, documentError: doc.reason } : row;
    });
    return { models, sources };
  }

  async read(signal: AbortSignal, force = false) {
    // A concurrent atomic rename discards the whole projection. Never pair
    // independently loaded models, source lists and search results.
    for (let attempt = 0; attempt < 3; ++attempt) {
      const revision = await this.catalog.revision(signal);
      const cached = this.cached?.revision === revision ? this.cached : undefined;
      const data = cached?.data ?? await this.catalog.load(signal);
      const now = this.now();
      // Directory mtimes do not reflect edits under nested folders. Periodic
      // reconciliation also tells expanded directory views to refresh once.
      const fallback = !cached || force || now - cached.scanned >= 30000;
      const probe = fallback || data.sources.length <= 256 || now - cached.probed >= 10000;
      const key = probe ? await fingerprint(data.sources, signal) : cached.fingerprint;
      const changed = fallback || key !== cached.fingerprint;
      const view = changed ? await this.project(data, signal) : cached.view;
      checkSignal(signal);
      if (revision !== await this.catalog.revision(signal)) continue;
      const scanned = changed ? now : cached.scanned;
      this.cached = { revision, data, fingerprint: key, view, scanned, probed: probe ? now : cached.probed };
      return { ...view, catalogRevision: revision, contentRevision: key + ':' + scanned };
    }
    return fail('CATALOG_BUSY', '型号库正在更新，请稍后重试。');
  }
}
