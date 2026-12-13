import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';

// Only a confirmed default save can create folders. A user-selected destination
// must already exist and is resolved by the normal registered-path workflow.
export async function prepareBinDirectory(scope: NativeModelScope, selected: unknown, signal: AbortSignal) {
  const root = scope.rootPath && path.join(scope.rootPath, '指令');
  const source = root && scope.sources.find(item => item.modelId === scope.modelId && item.type === 'directory'
    && item.resourceKind === 'command_library' && path.relative(root, item.absolutePath) === '');
  if (!source || typeof selected !== 'string' || !path.isAbsolute(selected)) {
    throw new RuntimeFailure('RESOURCE_NOT_REGISTERED', '请在型号库确认指令目录后重新保存。');
  }
  const day = path.basename(selected);
  const parts = ['独立指令', day];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day
    || path.relative(path.join(source.absolutePath, ...parts), selected) !== '') {
    throw new RuntimeFailure('OUTSIDE_REGISTERED_SCOPE', '默认保存目录与当前型号不匹配，请重新选择。');
  }
  let directory = await sourceRoot(source, signal);
  for (const part of parts) {
    signal.throwIfAborted();
    directory = path.join(directory, part);
    try { await mkdir(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const actual = await sourceRoot({ type: 'directory', absolutePath: directory }, signal);
    if (path.relative(directory, actual)) throw new RuntimeFailure('OUTSIDE_REGISTERED_SCOPE', '指令目录不能重定向。');
  }
  return { status: 'OK', sourceId: source.id, relativePath: parts.join('/'), type: 'directory', path: directory };
}
