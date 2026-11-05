import path from 'node:path';
import { access, realpath } from 'node:fs/promises';
import { inspectSourcePath } from '../../vtsuite-library/src/catalog/catalog.js';
import { resourceId, sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';

export interface ModelResourceSource {
  id: string;
  modelId: string;
  absolutePath: string;
  type: 'file' | 'directory';
  displayName?: string;
}

const isInside = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
};

export const nativePickerSelection = (stdout: string) => stdout.trim() || null;

export async function resolveRegisteredImport(filePath: string, sources: ModelResourceSource[], signal: AbortSignal) {
  signal.throwIfAborted();
  const selected = await inspectSourcePath(filePath, signal);
  if (selected.type !== 'file') throw new RuntimeFailure('FORMAT_UNSUPPORTED', '请选择监视准则或模板 JSON 文件。');
  const actual = await realpath(selected.absolutePath);
  if (path.extname(actual).toLowerCase() !== '.json') throw new RuntimeFailure('FORMAT_UNSUPPORTED', '监视准则和模板文件必须为 JSON 格式。');
  for (const source of sources) {
    let root: string;
    try { root = await sourceRoot(source, signal); } catch { continue; }
    const relative = path.relative(root, actual), inside = isInside(root, actual);
    if (source.type === 'file' ? actual === root : inside && relative !== '') {
      signal.throwIfAborted();
      return { resourceId: resourceId(source.id, source.type === 'file' ? '' : relative.replaceAll('\\', '/')), sourceName: path.basename(actual) };
    }
  }
  throw new RuntimeFailure('REGISTRATION_REQUIRED', '所选文件不在当前型号已登记的资源范围内；请先在型号库登记该文件或其所在目录。');
}

export async function resolveRegisteredSavePath(
  options: { sourceId: unknown; path?: unknown; filename?: unknown },
  sources: ModelResourceSource[],
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const source = sources.find(item => item.id === options.sourceId && item.type === 'directory');
  if (!source) throw new RuntimeFailure('MODEL_LIBRARY_REQUIRED', '请选择当前型号已登记的数据目录。');
  const root = await sourceRoot(source, signal);
  let target: string;
  if (typeof options.path === 'string' && options.path) {
    if (!path.isAbsolute(options.path)) throw new RuntimeFailure('INVALID_ARGUMENT', 'Desktop保存选择器必须返回绝对文件路径。');
    const parent = await realpath(path.dirname(options.path));
    target = path.join(parent, path.basename(options.path));
  } else {
    const filename = typeof options.filename === 'string' ? options.filename.trim() : '';
    if (!filename || path.isAbsolute(filename)) throw new RuntimeFailure('INVALID_ARGUMENT', '请通过保存选择器选择文件，或输入相对文件名。');
    const candidate = path.resolve(root, filename), parent = await realpath(path.dirname(candidate));
    target = path.join(parent, path.basename(candidate));
  }
  if (!isInside(root, target) || target === root) throw new RuntimeFailure('OUTSIDE_REGISTERED_SCOPE', '请将文件保存在所选的当前型号登记目录内。');
  const relative = path.relative(root, target);
  try { await access(target); throw new RuntimeFailure('FILE_EXISTS', '目标文件已存在；请选择新文件名。'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  signal.throwIfAborted();
  return { sourceId: source.id, relativePath: relative.replaceAll('\\', '/'), path: target };
}

const sameCanonicalPath = (left: string, right: string) => {
  const first = path.normalize(path.resolve(left)), second = path.normalize(path.resolve(right));
  return process.platform === 'win32' ? first.toLocaleLowerCase() === second.toLocaleLowerCase() : first === second;
};

export async function resolveExpectedSavePath(
  options: { sourceId: unknown; relativePath: unknown; expectedPath: unknown },
  sources: ModelResourceSource[],
  signal: AbortSignal,
) {
  if (typeof options.relativePath !== 'string' || typeof options.expectedPath !== 'string' || !path.isAbsolute(options.expectedPath))
    throw new RuntimeFailure('INVALID_ARGUMENT', '需要保存位置选择时记录的绝对路径和相对文件名。');
  let current: Awaited<ReturnType<typeof resolveRegisteredSavePath>>;
  try { current = await resolveRegisteredSavePath({ sourceId: options.sourceId, filename: options.relativePath }, sources, signal); }
  catch (error) {
    if ((error as { code?: string }).code === 'MODEL_LIBRARY_REQUIRED')
      throw new RuntimeFailure('RESOURCE_CHANGED', '所选型号资源目录已变化或取消登记，请重新选择保存位置。');
    throw error;
  }
  if (!sameCanonicalPath(current.path, options.expectedPath))
    throw new RuntimeFailure('RESOURCE_CHANGED', '所选型号资源目录或文件名已变化，请重新选择保存位置。');
  return current;
}
