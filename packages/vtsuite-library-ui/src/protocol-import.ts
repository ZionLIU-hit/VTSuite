export interface ProtocolDefinition { command_id: string; name?: string; category?: string; [key: string]: unknown }
export interface ProtocolCommandChange { commandId: string; definition: ProtocolDefinition }
export interface ProtocolImportConflict { sourceCommandId: string; sourceName: string; targetCommandId: string; targetName: string }

export function protocolImportConflicts(source: ProtocolDefinition[], target: ProtocolDefinition[]): ProtocolImportConflict[] {
  const targets = new Map(target.map(command => [command.command_id.toLocaleLowerCase(), command]));
  return source.flatMap(command => {
    const existing = targets.get(command.command_id.toLocaleLowerCase());
    return existing ? [{ sourceCommandId: command.command_id, sourceName: command.name ?? command.command_id, targetCommandId: existing.command_id, targetName: existing.name ?? existing.command_id }] : [];
  });
}

/** Apply only explicit skip/copy decisions. Existing target definitions are never replaced. */
export function buildProtocolImportChanges(source: ProtocolDefinition[], target: ProtocolDefinition[], decisions: Record<string, unknown>) {
  const targetById = new Map(target.map(command => [command.command_id.toLocaleLowerCase(), command]));
  const used = new Set(target.map(command => command.command_id.toLocaleLowerCase()));
  const changes: ProtocolCommandChange[] = [], skipped: string[] = [], imported: string[] = [];
  for (const raw of source) {
    const definition = structuredClone(raw), key = definition.command_id.toLocaleLowerCase(), existing = targetById.get(key);
    if (existing) {
      const decision = decisions[definition.command_id];
      if (decision !== 'skip' && decision !== 'copy') throw new Error(`请为重复指令 ${definition.command_id} 选择跳过或作为副本导入。`);
      if (decision === 'skip') { skipped.push(definition.command_id); continue; }
      const base = `${definition.command_id}_IMPORT`;
      let candidate = base, suffix = 1;
      while (used.has(candidate.toLocaleLowerCase())) candidate = `${base}${suffix++}`;
      definition.command_id = candidate; definition.name = `${definition.name ?? raw.command_id}（导入）`;
    }
    if (used.has(definition.command_id.toLocaleLowerCase())) throw new Error(`合并计划仍有重复指令 ID：${definition.command_id}。`);
    used.add(definition.command_id.toLocaleLowerCase()); imported.push(definition.command_id);
    changes.push({ commandId: definition.command_id, definition });
  }
  return { changes, imported, skipped };
}

export function chunkProtocolImportChanges(changes: ProtocolCommandChange[], maxBytes = 500 * 1024): ProtocolCommandChange[][] {
  const chunks: ProtocolCommandChange[][] = [];
  let current: ProtocolCommandChange[] = [], size = 24;
  for (const change of changes) {
    const bytes = new TextEncoder().encode(JSON.stringify(change)).byteLength + 1;
    if (bytes + 24 > maxBytes) throw new Error(`指令 ${change.commandId} 定义过大，不能通过有界导入安全传输。`);
    if (current.length && size + bytes > maxBytes) { chunks.push(current); current = []; size = 24; }
    current.push(change); size += bytes;
  }
  if (current.length) chunks.push(current);
  return chunks;
}
