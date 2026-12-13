import { sourceResourceKind } from '../../vtsuite-library/src/resource-kinds.js';
import type { UiSource } from './remote.js';

// Only resource references cross plugin boundaries. The drop target resolves
// them in the current model; never transfer a file path, bytes or editor values.
const commandType = 'application/x-vtsuite-command-ref-v1';

export type CommandDrag = { modelId: string; resourceId: string; name: string } & (
  | { kind: 'command'; commandId: string }
  | { kind: 'protocol' | 'bin'; commandId?: never }
);

export function libraryCommandDrag(source: UiSource, resourceId: string | undefined,
    childName?: string): CommandDrag | undefined {
  if (!source.exists || !resourceId || source.documentValid === false ||
      (source.type === 'directory') !== (childName !== undefined)) return;
  const filename = childName ?? source.absolutePath.split(/[\\/]/).at(-1);
  if (!filename) return;
  const name = childName ?? (source.displayName || filename);
  const purpose = sourceResourceKind(source);
  if (purpose === 'tc_protocol' && /\.(json|xml)$/i.test(filename))
    return { kind: 'protocol', modelId: source.modelId, resourceId, name };
  if (purpose === 'command_library' && /\.bin$/i.test(filename))
    return { kind: 'bin', modelId: source.modelId, resourceId, name };
}

function isLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && !!value.trim() && !value.includes('\0');
}

function isResourceId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 48000 || !/^vts1\.[\w-]+$/.test(value)) return false;
  const encoded = value.slice(5).replaceAll('-', '+').replaceAll('_', '/');
  const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
  const parts: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!Array.isArray(parts) || parts.length !== 2 || !isLabel(parts[0])) return false;
  const relative = parts[1];
  return typeof relative === 'string' && (!relative || (!/[\\:\0]/.test(relative)
    && relative.split('/').every(part => part && part !== '.' && part !== '..')));
}

export function hasCommandDrag(data: Pick<DataTransfer, 'types'>) {
  // DataTransfer contents are protected until drop. Never read them in dragover.
  return data.types.includes(commandType);
}

export function readCommandDrag(data: Pick<DataTransfer, 'types' | 'getData'>, modelId: string): CommandDrag | undefined {
  if (!modelId || !hasCommandDrag(data)) return;
  try {
    const text = data.getData(commandType);
    if (!text || text.length > 65536) return;
    const value = JSON.parse(text);
    if (!value || value.modelId !== modelId || !isLabel(value.name) || !isResourceId(value.resourceId)) return;
    const { name, kind, resourceId, commandId } = value;
    if (kind === 'command' && isLabel(commandId)) return { kind, modelId, resourceId, name, commandId };
    if ((kind === 'protocol' || kind === 'bin') && commandId === undefined) return { kind, modelId, resourceId, name };
  } catch { /* A foreign or malformed drag must leave the current step intact. */ }
}

export function commandDragProps(value: CommandDrag | undefined) {
  if (!value?.modelId || !value.resourceId || !value.name) return {};
  return {
    draggable: true,
    onDragStart({ dataTransfer }: { dataTransfer: Pick<DataTransfer, 'effectAllowed' | 'setData'> }) {
      const { kind, modelId, resourceId, commandId } = value;
      // Duplicate names in a picker may be disambiguated with an absolute path.
      const name = kind === 'command' ? value.name : value.name.split(/[\\/]/).at(-1);
      dataTransfer.effectAllowed = 'copy';
      dataTransfer.setData(commandType, JSON.stringify({ kind, modelId, resourceId, name, commandId }));
    },
  };
}
