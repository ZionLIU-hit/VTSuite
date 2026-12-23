import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { decodeResourceId, resourceId } from '../../vtsuite-library/src/search/resources.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';

type Binding = { node: string; interfaceId: string; sha256: string };
type Row = Record<string, any>;
const methods = new Set(['tc.bin.list', 'tc.bin.workset.list', 'tc.bin.workset.refresh',
  'tc.bin.describe', 'tc.bin.metadata.get', 'tc.bin.verify', 'tc.bin.edit.open']);
const interfaceId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const nodes = new Set(['VXWORK', 'VXWORKB', 'VXWORKBB', 'VXWORKC']);
const invalid = (): never => { throw new RuntimeFailure('INVALID_BIN_RESOURCE_ROUTES',
  '当前型号 .vtsuite/bin-resource-routes.json 不可用，请核对文件身份、格式和访问权限。'); };

export async function readBinRoutes(method: string, scope: NativeModelScope, signal: AbortSignal) {
  if (!scope.rootPath || !methods.has(method)) return;
  const directory = path.join(scope.rootPath, '.vtsuite');
  const file = path.join(directory, 'bin-resource-routes.json');
  try {
    signal.throwIfAborted();
    const folder = await lstat(directory).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (!folder) return;
    if (!folder.isDirectory() || folder.isSymbolicLink() || path.relative(directory, await realpath(directory))) invalid();
    const info = await lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (!info) return;
    if (!info.isFile() || info.isSymbolicLink() || info.size > 8 * 1024 * 1024) invalid();
    const fd = await open(file, 'r');
    let doc;
    try {
      const current = await fd.stat();
      if (!current.isFile() || current.ino !== info.ino || current.dev !== info.dev ||
          current.size !== info.size || path.relative(file, await realpath(file))) invalid();
      doc = JSON.parse((await fd.readFile({ encoding: 'utf8', signal })).replace(/^\uFEFF/, ''));
    } finally { await fd.close(); }
    if (doc?.schemaVersion !== 1 || doc.modelId !== scope.modelId || !doc.bindings ||
        typeof doc.bindings !== 'object' || Array.isArray(doc.bindings)) invalid();
    const allowed = new Set(scope.sources.filter(s => s.modelId === scope.modelId && s.resourceKind === 'command_library').map(s => s.id));
    const routes = new Map<string, Binding>();
    for (const [id, b] of Object.entries(doc.bindings as Record<string, Binding>)) {
      const [sid, rel] = decodeResourceId(id);
      if (resourceId(sid, rel) !== id || !nodes.has(b?.node) || typeof b.interfaceId !== 'string' ||
          !interfaceId.test(b.interfaceId) || /^0+(-0+)+$/.test(b.interfaceId) ||
          typeof b.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(b.sha256)) invalid();
      if (allowed.has(sid)) routes.set(id, b);
    }
    return routes.size ? routes : undefined;
  } catch {
    signal.throwIfAborted();
    return invalid();
  }
}

// Project onto RPC results only. A stale explicit assignment must stay unresolved
// so the picker cannot fall through to a group rule or another node destination.
export function applyBinRoutes(routes: Map<string, Binding>, result: Row, editing = false) {
  const project = (row: Row) => {
    const b = routes.get(row.resourceId);
    const meta = editing ? row : row.metadata;
    if (!b || !meta || meta.defaultInterfaceId) return row;
    const hashes = [row.payloadHash, meta.catalogHash, meta.lastVerifiedHash].filter(h => h != null);
    const match = (editing ? meta.node : meta.vtcNode) === b.node && !meta.editConflict && !meta.vtcUnindexed &&
      (!meta.vtcControl?.node || meta.vtcControl.node === b.node) && !meta.vtcControlOverride &&
      (!meta.payloadSemantics || meta.payloadSemantics === 'command_payload') &&
      hashes.length && hashes.every(h => typeof h === 'string' && h.toLowerCase() === b.sha256.toLowerCase());
    const updated = { ...meta, defaultInterfaceId: match ? b.interfaceId : 'invalid-imported-bin-route' };
    return editing ? updated : { ...row, metadata: updated };
  };
  return Array.isArray(result.items) ? { ...result, items: result.items.map(project) } : project(result);
}
