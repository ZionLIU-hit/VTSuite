import { COMMAND_CATEGORY, isGeneratedBin, projectFolders, resourceCategory, sourceResourceKind } from '../../vtsuite-library/src/resource-kinds.js';
import type { UiSource } from './remote.js';

function pathKey(value: string) {
  return value.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
}

export function registeredFileNames(files: readonly UiSource[]) {
  return new Set(files.map(file => pathKey(file.absolutePath).split('/').at(-1)));
}

export function defaultCategoryDirectory(sources: readonly UiSource[], rootPath: string | undefined, category: string) {
  const folder = category === COMMAND_CATEGORY ? COMMAND_CATEGORY : projectFolders.find(([, label]) => label === category)?.[0];
  if (!folder || !rootPath) return undefined;
  const expectedPath = pathKey(rootPath) + '/' + pathKey(folder);
  return sources.find(source => source.type === 'directory' && resourceCategory(source) === category
    && pathKey(source.absolutePath) === expectedPath);
}

export function groupRegisteredFiles(sources: readonly UiSource[]) {
  const directories = sources.filter(source => source.type === 'directory' && source.exists)
    .map(source => ({ source, path: pathKey(source.absolutePath), category: resourceCategory(source) }));
  const topLevel: UiSource[] = [];
  const children = new Map<string, UiSource[]>();
  for (const entry of sources) {
    const itemPath = pathKey(entry.absolutePath);
    const category = resourceCategory(entry);
    const parent = directories
      .filter(directory => directory.source.modelId === entry.modelId
        && directory.category === category
        && directory.path !== itemPath
        && itemPath.startsWith(directory.path + '/'))
      .sort((left, right) => right.path.length - left.path.length)[0]?.source;
    if (!parent) {
      topLevel.push(entry);
      continue;
    }
    const siblings = children.get(parent.id) ?? [];
    siblings.push(entry);
    children.set(parent.id, siblings);
  }
  const sort = (left: UiSource, right: UiSource) => Number(right.type === 'directory') - Number(left.type === 'directory')
    || (left.displayName || pathKey(left.absolutePath)).localeCompare(right.displayName || pathKey(right.absolutePath), 'zh-CN');
  topLevel.sort(sort);
  for (const siblings of children.values()) siblings.sort(sort);
  return { topLevel, children };
}

export function isLooseCommand(source: Pick<UiSource, 'type' | 'resourceKind' | 'tags' | 'category'>) {
  return source.type === 'file' && sourceResourceKind(source) === 'command_library' && resourceCategory(source) === COMMAND_CATEGORY;
}

// Keep the original registration and file path for every command action.
export function commandGroups(sources: readonly UiSource[], rootPath?: string) {
  const primary = defaultCategoryDirectory(sources, rootPath, COMMAND_CATEGORY);
  const groups = new Map<string, UiSource[]>();
  const dayFormat = new Intl.DateTimeFormat('sv-SE');
  const byName = new Intl.Collator('zh-CN', { numeric: true });
  const remaining: UiSource[] = [];
  const folders = sources.filter(source => source.exists && source.type === 'directory'
    && resourceCategory(source) === COMMAND_CATEGORY).map(folder => pathKey(folder.absolutePath) + '/');
  const managed = primary && pathKey(primary.absolutePath) + '/';
  for (const source of sources) {
    const file = pathKey(source.absolutePath);
    const direct = managed && file.slice(0, file.lastIndexOf('/') + 1) === managed;
    if (!isLooseCommand(source) || (!direct && folders.some(folder => file.startsWith(folder)))) {
      remaining.push(source);
      continue;
    }
    const runtime = isGeneratedBin(source) && /\/generated\/artifact_[^/]+\.bin$/.test(file);
    const prefix = runtime ? '运行时生成' : '独立指令';
    const date = new Date(source.createdAt ?? '');
    const day = Number.isFinite(date.getTime()) ? dayFormat.format(date) : '';
    const name = day ? prefix + ' · ' + day : prefix;
    const entries = groups.get(name) ?? [];
    entries.push(source);
    groups.set(name, entries);
  }
  for (const entries of groups.values()) entries.sort((a, b) => byName.compare(a.displayName || a.absolutePath, b.displayName || b.absolutePath));
  return { remaining, groups: [...groups].sort(([a], [b]) => b.slice(-10).localeCompare(a.slice(-10)) || byName.compare(a, b)) };
}
