import { createSearchMatcher } from './telemetry-search.js';

export interface ExplorerSearchFolder { id: string; name: string; parentId: string }
export interface ExplorerSearchPacket { key: string; id: string; name: string; parentId: string }
export interface ExplorerSearchResult {
  visibleFolders: Set<string>;
  expandedFolders: Set<string>;
  visiblePackets: Set<string>;
}

export function filterTelemetryExplorerTree(
  query: string,
  folders: ExplorerSearchFolder[],
  packets: ExplorerSearchPacket[],
  includeAll = false,
): ExplorerSearchResult {
  const searching = !!query.trim();
  const visibleFolders = new Set<string>();
  const expandedFolders = new Set<string>();
  const visiblePackets = new Set<string>();
  if (!searching) {
    folders.forEach(folder => visibleFolders.add(folder.id));
    packets.forEach(packet => visiblePackets.add(packet.key));
    return { visibleFolders, expandedFolders, visiblePackets };
  }

  const matches = createSearchMatcher(query);
  const folderById = new Map(folders.map(folder => [folder.id, folder]));
  const childFolders = new Map<string, ExplorerSearchFolder[]>();
  const childPackets = new Map<string, ExplorerSearchPacket[]>();
  for (const folder of folders) childFolders.set(folder.parentId, [...(childFolders.get(folder.parentId) ?? []), folder]);
  for (const packet of packets) childPackets.set(packet.parentId, [...(childPackets.get(packet.parentId) ?? []), packet]);

  const folderPathValues = (folderId: string, visiting = new Set<string>()): unknown[] => {
    const folder = folderById.get(folderId);
    if (!folder || visiting.has(folderId)) return [];
    const next = new Set(visiting).add(folderId);
    return [...folderPathValues(folder.parentId, next), folder.id, folder.name];
  };
  const matchesFolder = (folder: ExplorerSearchFolder) => matches(folderPathValues(folder.id));

  const includeSubtree = (folderId: string, visiting = new Set<string>()) => {
    if (visiting.has(folderId)) return;
    const next = new Set(visiting).add(folderId);
    visibleFolders.add(folderId);
    expandedFolders.add(folderId);
    for (const packet of childPackets.get(folderId) ?? []) visiblePackets.add(packet.key);
    for (const child of childFolders.get(folderId) ?? []) includeSubtree(child.id, next);
  };

  const includeAncestors = (parentId: string, visiting = new Set<string>()) => {
    if (!parentId || visiting.has(parentId)) return;
    const folder = folderById.get(parentId);
    if (!folder) return;
    const next = new Set(visiting).add(parentId);
    visibleFolders.add(parentId);
    expandedFolders.add(parentId);
    includeAncestors(folder.parentId, next);
  };

  if (includeAll) {
    folders.forEach(folder => { visibleFolders.add(folder.id); expandedFolders.add(folder.id); });
    packets.forEach(packet => visiblePackets.add(packet.key));
    return { visibleFolders, expandedFolders, visiblePackets };
  }

  for (const folder of folders) {
    if (matchesFolder(folder)) includeSubtree(folder.id);
  }
  for (const packet of packets) {
    if (matches([...folderPathValues(packet.parentId), packet.id, packet.name])) {
      visiblePackets.add(packet.key);
      includeAncestors(packet.parentId);
    }
  }
  for (const folderId of [...visibleFolders]) includeAncestors(folderById.get(folderId)?.parentId ?? '');
  return { visibleFolders, expandedFolders, visiblePackets };
}
