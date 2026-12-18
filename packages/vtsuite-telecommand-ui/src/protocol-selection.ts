import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { decodeResourceId } from '../../vtsuite-library/src/search/resources.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

// This is UI state, separate from protocol files, import history and runtime caches.
function fingerprint(scope: NativeModelScope, id: string) {
  const [sid, relative] = decodeResourceId(id);
  const source = scope.sources.find(row => row.id === sid);
  if (!source || (source.type === 'file' ? !!relative : !relative)) return;
  return digest(JSON.stringify([source.type, path.normalize(source.absolutePath), source.resourceKind]));
}

export async function protocolSelection(catalog: string, scope: NativeModelScope, args: Record<string, unknown>,
    signal: AbortSignal, checkOwner: () => void) {
  const folder = catalog + '.tc-selection';
  const file = path.join(folder, digest(scope.modelId) + '.json');
  checkOwner();
  if (args.action === 'read') {
    let data: string;
    try { data = await readFile(file, { signal, encoding: 'utf8' }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'OK' };
      throw error;
    }
    const saved = JSON.parse(data);
    if (saved?.modelId !== scope.modelId || typeof saved.resourceId !== 'string' || saved.schema !== 1)
      throw new Error('遥控协议加载记录无效，请重新选择协议库。');
    if (!saved.resourceId) return { status: 'OK', resourceId: '' };
    const source = fingerprint(scope, saved.resourceId);
    if (!source || source !== saved.source) return { status: 'OK', unavailable: true };
    return { status: 'OK', resourceId: saved.resourceId };
  }
  if (args.action !== 'save' || typeof args.resourceId !== 'string') throw new Error('遥控协议加载记录参数无效。');
  const resourceId = args.resourceId;
  const source = resourceId ? fingerprint(scope, resourceId) : undefined;
  if (resourceId && !source) throw new Error('遥控协议不属于当前型号，无法记住选择。');
  await mkdir(folder, { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify({ schema: 1, modelId: scope.modelId, resourceId, source }), { flag: 'wx', signal });
    signal.throwIfAborted();
    checkOwner();
    await rename(temp, file);
  } finally {
    await unlink(temp).catch(() => {});
  }
  return { status: 'OK' };
}
