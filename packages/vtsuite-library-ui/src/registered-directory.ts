import { resourceCategory } from '../../vtsuite-library/src/resource-kinds.js';
import type { UiSource } from './remote.js';

function pathKey(value: string) {
  return value.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
}

export function registeredFileNames(files: readonly UiSource[]) {
  return new Set(files.map(file => pathKey(file.absolutePath).split('/').at(-1)));
}

export function groupRegisteredFiles(sources: readonly UiSource[]) {
  const placements = new Map<string, UiSource>();
  for (const directory of sources) {
    if (directory.type === 'directory' && directory.exists) {
      placements.set(JSON.stringify([directory.modelId, resourceCategory(directory), pathKey(directory.absolutePath)]), directory);
    }
  }
  const topLevel: UiSource[] = [];
  const children = new Map<string, UiSource[]>();
  for (const file of sources) {
    const filename = pathKey(file.absolutePath);
    const parent = file.type === 'file' && placements.get(JSON.stringify([
      file.modelId, resourceCategory(file), filename.slice(0, filename.lastIndexOf('/')),
    ]));
    if (!parent) {
      topLevel.push(file);
      continue;
    }
    const siblings = children.get(parent.id) ?? [];
    siblings.push(file);
    children.set(parent.id, siblings);
  }
  return { topLevel, children };
}
