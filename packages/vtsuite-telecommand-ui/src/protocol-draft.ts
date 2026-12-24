import { withControlIds, type ControlDraft } from './control-ids.js';
import { displayCommandCode } from './bin-identity.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
export type CommandDefinition = Record<string, any> & { command_id: string; name: string; category?: string };

export interface ProtocolDraft {
  resourceId: string;
  baseVersion: string;
  commands: CommandDefinition[];
  categories: string[];
  originalCommands: CommandDefinition[];
  originalCategories: string[];
  changed: Set<string>;
  removed: Set<string>;
  dirty: boolean;
  lastImport?: { sourceResourceId: string; sourceName: string; sourceVersion: string; addedCommandIds: string[]; addedCategories: string[] };
}

export function createProtocolDraft(input: { resourceId: string; version: string; commands: CommandDefinition[]; categories?: string[] }): ProtocolDraft {
  const commands = structuredClone(input.commands);
  return {
    resourceId: input.resourceId,
    baseVersion: input.version,
    commands,
    categories: [...new Set([...(input.categories ?? []), ...commands.map(c => c.category || '未分类')])],
    originalCommands: structuredClone(commands),
    originalCategories: [...new Set([...(input.categories ?? []), ...commands.map(c => c.category || '未分类')])],
    changed: new Set(),
    removed: new Set(),
    dirty: false,
  };
}

export function discardProtocolDraft(draft: ProtocolDraft): ProtocolDraft {
  return createProtocolDraft({ resourceId: draft.resourceId, version: draft.baseVersion, commands: draft.originalCommands, categories: draft.originalCategories });
}

export function draftSummary(commands: CommandDefinition[], query = '') {
  const matches = createSearchMatcher(query);
  return commands.flatMap(c => {
    const node = c.metadata?.sunwise_control?.node;
    if (!matches([c.command_id, c.name, c.description, c.category || '未分类',
      displayCommandCode(c.command_id, node), displayCommandCode(c.command_id, node, false)])) return [];
    return [{ command_id: c.command_id, name: c.name, description: c.description ?? '', category: c.category || '未分类',
      generator_type: c.generator_type, target_type: c.target_type, ...(node && { vtcNode: node }),
      ...(c.metadata?.default_interface_id && { defaultInterfaceId:c.metadata.default_interface_id }) }];
  });
}

export function addCommand(draft: ProtocolDraft, definition: CommandDefinition): ProtocolDraft {
  const commandId = String(definition.command_id ?? '').trim();
  if (!commandId || draft.commands.some(c => c.command_id.trim().toLowerCase() === commandId.toLowerCase())) throw new Error('指令 ID 不能为空或重复。');
  const next = structuredClone(draft), copy = structuredClone(definition);
  copy.command_id = commandId;
  copy.category = String(copy.category ?? '').trim() || '未分类';
  next.commands.push(copy);
  next.categories = [...new Set([...next.categories, copy.category])];
  next.changed.add(commandId); next.removed.delete(commandId); next.dirty = true;
  return next;
}

export function replaceCommand(draft: ProtocolDraft, commandId: string, definition: CommandDefinition): ProtocolDraft {
  if (definition.command_id !== commandId) throw new Error('编辑指令时不能修改其 ID。');
  const index = draft.commands.findIndex(c => c.command_id === commandId);
  if (index < 0) throw new Error(`找不到指令 ${commandId}。`);
  const next = structuredClone(draft);
  next.commands[index] = structuredClone(definition);
  const category = String(definition.category ?? '').trim() || '未分类';
  next.commands[index].category = category;
  next.categories = [...new Set([...next.categories, category])];
  next.changed.add(commandId); next.dirty = true;
  return next;
}

export function removeCommand(draft: ProtocolDraft, commandId: string): ProtocolDraft {
  if (!draft.commands.some(c => c.command_id === commandId)) throw new Error(`找不到指令 ${commandId}。`);
  const next = structuredClone(draft);
  const existedOnDisk = next.originalCommands.some(c => c.command_id === commandId);
  next.commands = next.commands.filter(c => c.command_id !== commandId);
  next.changed.delete(commandId);
  if (existedOnDisk) next.removed.add(commandId); else next.removed.delete(commandId);
  next.dirty = true;
  return next;
}

export function cloneCommand(draft: ProtocolDraft, commandId: string, newCommandId: string, newName: string, ids?: ControlDraft): ProtocolDraft {
  const source = draft.commands.find(c => c.command_id === commandId);
  if (!source) throw new Error(`找不到指令 ${commandId}。`);
  const name = newCommandId.trim();
  if (!name || draft.commands.some(c => c.command_id.trim().toLowerCase() === name.toLowerCase())) throw new Error('复制指令需要一个未使用的指令 ID。');
  return addCommand(draft, { ...source, ...(ids && { metadata: withControlIds(source.metadata, ids) }), command_id: name, name: newName.trim() || `${source.name} 副本` });
}

export function renameCategory(draft: ProtocolDraft, from: string, to: string): ProtocolDraft {
  const oldName = from.trim(), newName = to.trim();
  if (!oldName || !newName) throw new Error('分类名称不能为空。');
  if (!draft.categories.includes(oldName)) throw new Error(`找不到分类 ${oldName}。`);
  const next = structuredClone(draft);
  next.categories = [...new Set(next.categories.map(c => c === oldName ? newName : c))];
  next.commands = next.commands.map(c => c.category === oldName ? { ...c, category: newName } : c);
  for (const command of next.commands) if (command.category === newName) next.changed.add(command.command_id);
  next.dirty = true;
  return next;
}

export function removeCategory(draft: ProtocolDraft, category: string): ProtocolDraft {
  const name = category.trim();
  if (!draft.categories.includes(name)) throw new Error(`找不到分类 ${name}。`);
  const next = structuredClone(draft);
  next.categories = next.categories.filter(c => c !== name);
  next.commands = next.commands.map(c => c.category === name ? { ...c, category: '未分类' } : c);
  for (const command of next.commands) if (command.category === '未分类' && draft.commands.some(c => c.command_id === command.command_id && c.category === name)) next.changed.add(command.command_id);
  if (next.commands.some(c => c.category === '未分类') && !next.categories.includes('未分类')) next.categories.push('未分类');
  next.dirty = true;
  return next;
}

export function moveCommands(draft: ProtocolDraft, commandIds: string[], category: string): ProtocolDraft {
  const target = category.trim();
  if (!target) throw new Error('目标分类不能为空。');
  const selected = new Set(commandIds);
  if ([...selected].some(id => !draft.commands.some(c => c.command_id === id))) throw new Error('所选指令已不在当前协议库中。');
  const next = structuredClone(draft);
  next.commands = next.commands.map(c => selected.has(c.command_id) ? { ...c, category: target } : c);
  next.categories = [...new Set([...next.categories, target])];
  for (const id of selected) next.changed.add(id);
  next.dirty ||= selected.size > 0;
  return next;
}

export function addCategory(draft: ProtocolDraft, category: string): ProtocolDraft {
  const name = category.trim();
  if (!name) throw new Error('分类名称不能为空。');
  if (draft.categories.includes(name)) throw new Error(`分类“${name}”已经存在。`);
  // An empty category does not change command definitions or their cached structure groups.
  return { ...draft, categories: [...draft.categories, name], dirty: true };
}

export function commandChanges(draft: ProtocolDraft) {
  return [
    ...draft.commands.filter(c => draft.changed.has(c.command_id)).map(definition => ({ commandId: definition.command_id, definition: structuredClone(definition) })),
    ...[...draft.removed].map(commandId => ({ commandId, remove: true as const })),
  ];
}

export function chunkCommandChanges(changes: Record<string, unknown>[], maxBytes = 600 * 1024) {
  const chunks: Record<string, unknown>[][] = [];
  let current: Record<string, unknown>[] = [];
  let currentBytes = 24;
  for (const change of changes) {
    const bytes = new TextEncoder().encode(JSON.stringify(change)).byteLength + 1;
    if (bytes + 24 > maxBytes) throw new Error('单条指令定义过大，无法通过有界协议更新传输。请减少单条定义的字段规模后重试。');
    if (current.length && currentBytes + bytes > maxBytes) { chunks.push(current); current = []; currentBytes = 24; }
    current.push(change);
    currentBytes += bytes;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

export function protocolImportConflicts(draft: ProtocolDraft, incoming: CommandDefinition[]) {
  const ids = new Set(draft.commands.map(command => command.command_id.toLocaleLowerCase()));
  return incoming.filter(command => ids.has(command.command_id.toLocaleLowerCase())).map(command => command.command_id);
}

export function mergeProtocolImport(draft: ProtocolDraft, input: { sourceResourceId: string; sourceName: string; sourceVersion: string; commands: CommandDefinition[]; categories: string[] }, conflicts: Record<string, 'skip' | 'copy'> = {}) {
  const previousCategories = new Set(draft.categories);
  let next = structuredClone(draft), addedCommandIds: string[] = [];
  const usedIds = new Set(next.commands.map(command => command.command_id.toLocaleLowerCase()));
  for (const source of input.commands) {
    let definition = structuredClone(source);
    if (usedIds.has(definition.command_id.toLocaleLowerCase())) {
      if (conflicts[definition.command_id] !== 'copy') continue;
      const base = definition.command_id + '_IMPORT';
      let candidate = base, suffix = 1;
      while (usedIds.has(candidate.toLocaleLowerCase())) candidate = base + String(suffix++);
      definition.command_id = candidate;
      definition.name = definition.name + '（导入）';
    }
    next = addCommand(next, definition);
    addedCommandIds.push(definition.command_id);
    usedIds.add(definition.command_id.toLocaleLowerCase());
  }
  next.categories = [...new Set([...next.categories, ...input.categories, ...next.commands.map(command => command.category || '未分类')])];
  next.dirty = true;
  next.lastImport = {
    sourceResourceId: input.sourceResourceId,
    sourceName: input.sourceName,
    sourceVersion: input.sourceVersion,
    addedCommandIds,
    addedCategories: input.categories.filter(category => !previousCategories.has(category)),
  };
  return next;
}

export function undoLastProtocolImport(draft: ProtocolDraft) {
  if (!draft.lastImport) return draft;
  const lastImport = draft.lastImport;
  let next = structuredClone(draft);
  for (const id of lastImport.addedCommandIds) {
    if (next.commands.some(command => command.command_id === id)) next = removeCommand(next, id);
  }
  const importedCategories = new Set(lastImport.addedCategories);
  next.categories = next.categories.filter(category => !importedCategories.has(category) || next.commands.some(command => command.category === category));
  next.lastImport = undefined;
  next.dirty = true;
  return next;
}
