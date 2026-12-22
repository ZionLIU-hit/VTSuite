import { projectFolders, resourceCategory } from '../../vtsuite-library/src/resource-kinds.js';
import type { UiSource } from './remote.js';

function pathKey(value: string) {
  return value.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
}

export function registeredFileNames(files: readonly UiSource[]) {
  return new Set(files.map(file => pathKey(file.absolutePath).split('/').at(-1)));
}

export function defaultCategoryDirectory(sources: readonly UiSource[], rootPath: string | undefined, category: string) {
  const folder = projectFolders.find(([, label]) => label === category)?.[0];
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
    // Children come from live directory listings, which cannot show deleted paths.
    if (!entry.exists) { topLevel.push(entry); continue; }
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
