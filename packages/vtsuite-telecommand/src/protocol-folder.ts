import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isProtocolDirectory } from '../../vtsuite-library/src/resource-kinds.js';
import { sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';

const managed = '@model-protocol';
function pathPart(value: string) {
  if (!value || value.trim() !== value || /[<>:"/\\|?*\x00-\x1f]|[.]$/.test(value)
      || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(value) || value.length > 255)
    throw new RuntimeFailure('INVALID_ARGUMENT', '请输入有效的文件或文件夹名称。');
  return value;
}
function roots(scope: NativeModelScope, includeId = '') {
  const modelFolder = scope.rootPath && path.join(scope.rootPath, '协议');
  const result = modelFolder ? [{ id: managed, name: '协议', path: modelFolder }] : [];
  for (const source of scope.sources) {
    if (source.modelId !== scope.modelId || !isProtocolDirectory(source, 'tc_protocol')
        || (source.id !== includeId && modelFolder && !path.relative(modelFolder, source.absolutePath))) continue;
    result.push({ id: source.id, name: source.displayName || path.basename(source.absolutePath), path: source.absolutePath });
  }
  return result;
}

// The model's shared protocol directory may be missing or tagged for TM.
// Never change that registration or grant access to sibling files.
async function directory(scope: NativeModelScope, id: string, folder: string, create: boolean, signal: AbortSignal) {
  const root = roots(scope, id).find(item => item.id === id);
  if (!root) throw new RuntimeFailure('RESOURCE_NOT_REGISTERED', '请选择当前型号的协议目录。');
  const segments = folder ? folder.split('/').map(pathPart) : [];
  if (segments.length > 30) throw new RuntimeFailure('INVALID_ARGUMENT', '协议子目录层级过多。');
  if (id === managed) segments.unshift('协议');
  let current = await sourceRoot({ type: 'directory', absolutePath: id === managed ? scope.rootPath! : root.path }, signal);
  for (const part of segments) {
    signal.throwIfAborted();
    current = path.join(current, part);
    if (create) await mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const entry = await lstat(current).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!entry) return;
    if (!entry.isDirectory() || entry.isSymbolicLink() || path.relative(current, await realpath(current)))
      throw new RuntimeFailure('OUTSIDE_REGISTERED_SCOPE', '不能保存到链接或非目录路径。');
  }
  return current;
}

export async function listProtocolFolders(scope: NativeModelScope, sourceId: string, folder: string, signal: AbortSignal) {
  const options = roots(scope, sourceId);
  const id = sourceId || options[0]?.id;
  if (!id) throw new RuntimeFailure('ROOT_REQUIRED', '请先设置型号主目录或登记一个协议文件夹。');
  const dir = await directory(scope, id, folder, false, signal);
  const children = dir ? (await readdir(dir, { withFileTypes: true })).filter(entry =>
    entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith('.')).map(entry => entry.name).sort((a,b) => a.localeCompare(b, 'zh-CN')) : [];
  return { status: 'OK', roots: options, id, children };
}

export async function protocolDestination(scope: NativeModelScope, id: string, folder: string, name: string, signal: AbortSignal) {
  if (path.extname(pathPart(name)).toLowerCase() !== '.json')
    throw new RuntimeFailure('INVALID_ARGUMENT', '遥控协议库文件名需要以 .json 结尾。');
  const absolutePath = await directory(scope, id, folder, true, signal);
  if (!absolutePath) throw new RuntimeFailure('SOURCE_MISSING', '保存目录不可用。');
  const sourceId = randomUUID(), category = '协议与配置';
  const target = { id: sourceId, modelId: scope.modelId, type: 'directory' as const, resourceKind: 'tc_protocol' as const,
    absolutePath, displayName: path.basename(absolutePath), category };
  return { scope: { ...scope, sources: [...scope.sources, target] }, destination: { sourceId, relativePath: name },
    registration: { absolutePath: path.join(absolutePath, name), category } };
}
