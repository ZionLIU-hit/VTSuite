import { controlInitial, isControlProtocol } from './control-parameters.js';
import { parseComposition } from './composition.js';

type Command = Record<string, any>;

export interface ProtocolStructure<T extends Command = Command> {
  key: string;
  name: string;
  members: T[];
  preset: boolean;
  scene?: boolean;
}

function hasInitialValue(field: Command) {
  return field && (field.input_mode ?? field.inputMode) !== 'fixed' && controlInitial(field) != null;
}

function isPreset(command: Command) {
  return !command.metadata?.vtsuite_template_id && isControlProtocol(command) &&
    Array.isArray(command.parameters) && command.parameters.some(hasInitialValue);
}

// Compare the entire JSON structure, not a hash or the generated payload.
// Native snapshots can reorder object keys. Array order (including overlapping
// fields), fixed bytes, control routing and unknown encoding metadata matter.
function canonical(_key: string, value: any) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const keys = Object.keys(value);
  if (!keys.some((k, i) => i > 0 && keys[i - 1] > k)) return value;
  return Object.fromEntries(keys.sort().map(k => [k, value[k]]));
}

function fieldStructure(field: Command) {
  if (!hasInitialValue(field)) return field;
  const { default_value, output_value, metadata, ...spec } = field;
  const { xlsx_initial_value, ...layout } = metadata ?? {};
  return [spec, layout];
}

export function structuralFieldChange(before: Command | undefined, after: Command) {
  if (!before || before.packet_role || after.packet_role) return false;
  return JSON.stringify(fieldStructure(before), canonical) !== JSON.stringify(fieldStructure(after), canonical);
}

function signature(command: Command) {
  const { command_id, category, name, description, parameters, metadata, target_type, send_interface_profile, ...structure } = command;
  // A local endpoint preference does not change the preset's layout.
  const { sunwise_source, sunwise_aliases, default_interface_id, ...control } = metadata;
  const fields = parameters.map(fieldStructure);
  return JSON.stringify([structure, control, fields], canonical);
}

function title(members: Command[]) {
  const names = members.map(row => String(row.name || row.command_id).trim());
  if (names.length === 1 || names.every(name => name === names[0])) return names[0];
  const fields = members[0].parameters.filter(hasInitialValue);
  // Use the common part of the shortest title, without a specific preset suffix.
  const shortest = names.reduce((a, b) => a.length <= b.length ? a : b);
  let stem = shortest.split(/[-_（(=]/, 1)[0].trim();
  while (stem.length >= 3 && !names.every(name => name.includes(stem))) stem = stem.slice(0, -1);
  if (stem.length >= 3) return stem;
  return fields.length === 1 && fields[0].name ? fields[0].name : shortest;
}

// Draft operations replace the commands array. During search, polling and value
// edits the same immutable snapshot can be reused without re-reading every field.
const cache = new WeakMap<readonly Command[], { structures: ProtocolStructure[]; presets: Command[] }>();

function index(commands: readonly Command[]) {
  const cached = cache.get(commands);
  if (cached) return cached;
  const structures: ProtocolStructure[] = [], presets: Command[] = [];
  const groups = new Map<string, ProtocolStructure>();
  for (const command of commands) {
    if (!isPreset(command)) {
      structures.push({ key: 'command:' + command.command_id, name: command.name || command.command_id, members: [command], preset: false });
      continue;
    }
    presets.push(command);
    // Group only checked, round-trippable scene layouts. A field with a similar
    // name or a different route must never become a 38-field template.
    const scene = parseComposition(command);
    const shape = scene ? 'scene:' + scene.templateKey : signature(command);
    let group = groups.get(shape);
    const key = 'preset:' + command.command_id;
    if (!group) {
      group = { key, name: '', members: [], preset: true, ...(scene && { scene: true }) };
      groups.set(shape, group);
      structures.push(group);
    }
    if (key < group.key) group.key = key;
    group.members.push(command);
  }
  const counts = new Map<string, number>();
  for (const group of groups.values()) {
    group.name = group.scene ? '动力学场景注入' : title(group.members);
    counts.set(group.name, (counts.get(group.name) ?? 0) + 1);
  }
  const names = new Set<string>();
  for (const group of groups.values()) {
    let name = group.name;
    if (!group.scene && counts.get(name)! > 1) name += ' · ' + group.members[0].parameters.filter(hasInitialValue).length + ' 参数';
    const qualified = name;
    for (let n = 2; names.has(name); n++) name = qualified + ' (' + n + ')';
    names.add(name);
    group.name = name;
  }
  const result = { structures, presets };
  cache.set(commands, result);
  return result;
}

export function protocolStructures<T extends Command>(commands: readonly T[]): ProtocolStructure<T>[] {
  return index(commands).structures as ProtocolStructure<T>[];
}

export function presetCommands<T extends Command>(commands: readonly T[]): T[] {
  return index(commands).presets as T[];
}

// Project each template once. Searching for a particular instance must not
// move a shared template to the folder of that one search result.
export function structureCategory(group: ProtocolStructure) {
  const path = (row: Command) => String(row.category || '未分类').split('/').filter(Boolean);
  const common = path(group.members[0]);
  for (const row of group.members.slice(1)) {
    const parts = path(row);
    const mismatch = common.findIndex((part, i) => part !== parts[i]);
    if (mismatch >= 0) common.length = mismatch;
    if (!common.length) return '共享协议';
  }
  return common.join('/') || '未分类';
}

// A category is part of the draft even when no command uses it. Do not
// reintroduce legacy instance folders hidden by a shared template.
export function protocolSections<T extends {folder: string}>(
  groups: T[], categorized: boolean, categories: readonly string[],
  commands: readonly Command[], matchesFolder: (name: string) => boolean,
) {
  const sections = new Map<string, T[]>();
  if (categorized) {
    const used = new Set(commands.map(row => row.category || '未分类'));
    const visible = new Set(groups.map(group => group.folder));
    for (const name of categories) {
      if (visible.has(name) || (!used.has(name) && matchesFolder(name))) sections.set(name, []);
    }
  }
  for (const group of groups) {
    const key = categorized ? group.folder : '';
    if (!sections.has(key)) sections.set(key, []);
    sections.get(key)!.push(group);
  }
  return [...sections.entries()];
}
