type Field = Record<string, any>;
export type HeaderChoice = { label: string; value: number };
export const serviceRoles = ['service_type', 'service_subtype'] as const;
export function isHeaderRole(role: unknown): boolean {
  return role === 'service_type' || role === 'service_subtype' || role === 'destination_address';
}

// Only text entered in a HEX editor is hex by default. Stored numeric values,
// including old decimal strings, must survive a round trip without conversion.
export function parseHeaderHex(text: string, bits: number): number | undefined {
  const digits = text.trim().replace(/^0x/i, '').replace(/[ \t]/g, '');
  if (!/^[\da-f]+$/i.test(digits) || digits.length > Math.ceil(bits / 4)) return;
  const value = Number.parseInt(digits, 16);
  if (Number.isSafeInteger(value) && value < 2 ** bits) return value;
}

function storedNumber(value: unknown, bits: number) {
  if (typeof value !== 'number' && typeof value !== 'string') return;
  const text = String(value).trim();
  if (!text) return;
  const n = /^(?:\d+|0x[\da-f]+)$/i.test(text) ? Number(text) : parseHeaderHex(text, bits);
  if (n !== undefined && Number.isSafeInteger(n) && n >= 0 && n < 2 ** bits) return n;
}

export function formatHeaderHex(value: unknown, bits: number): string {
  const n = storedNumber(value, bits);
  return n === undefined ? '' : n.toString(16).toUpperCase().padStart(Math.ceil(bits / 4), '0');
}

const defaults: Record<string, HeaderChoice[]> = {
  service_type: [{ label: '84', value: 0x84 }],
  service_subtype: [{ label: '03', value: 3 }, { label: '04', value: 4 }],
  destination_address: [
    { label: '飞控', value: 0x0404 },
    { label: '综2', value: 0x0418 },
    { label: '图导', value: 0x0420 },
  ],
};

function ownOptions(field: Field): HeaderChoice[] {
  const address = field.packet_role === 'destination_address';
  const result: HeaderChoice[] = [];
  const source = field.input_options ?? field.enum_entries ?? [];
  if (!Array.isArray(source)) return result;
  for (const option of source) {
    const value = storedNumber(option?.value ?? option?.output_value, address ? 16 : 8);
    let label = String(option?.label ?? option?.name ?? '').trim();
    if (address) label = label.replace(/\s*[（(][\da-f]{4}[）)]$/i, '').trim() || label;
    if (value !== undefined && label) result.push({ label, value });
  }
  return result;
}

// Older catalogs sometimes kept the selected address label as the initial
// value. Resolve it before changing the dictionary or copying the header.
export function headerNumber(field: Field, value: unknown): number | undefined {
  const bits = field.packet_role === 'destination_address' ? 16 : 8;
  if (typeof value === 'string' && !/^(?:\d+|0x[\da-f]+)$/i.test(value.trim())) {
    const label = value.trim();
    const option = headerOptions(field).find(item => item.label === label ||
      (field.packet_role === 'destination_address' && item.label + '（' + formatHeaderHex(item.value, bits) + '）' === label));
    if (option) return option.value;
  }
  return storedNumber(value, bits);
}

export function isZlqCommand(command: Field) {
  return !command.binary_passthrough && (command.packet_format ?? command.command_packet_template?.compiled_format?.packet_format ?? command.format?.packet_format) === 'zlq';
}

function distinct(options: HeaderChoice[]) {
  const seen = new Set<string>();
  return options.filter(({ label }) => {
    if (seen.has(label)) return false;
    seen.add(label);
    return true;
  });
}

// Draft operations replace the commands array. Cache the two suggestion lists
// so opening a dropdown or typing in a large library does not rescan every field.
const pools = new WeakMap<readonly Field[], Map<string, HeaderChoice[]>>();
function sharedOptions(commands: readonly Field[], role: string): HeaderChoice[] {
  let pool = pools.get(commands);
  if (!pool) {
    pool = new Map();
    for (const command of commands) {
      if (!isZlqCommand(command)) continue;
      for (const field of command.parameters ?? []) {
        const key = field.packet_role;
        if (key !== 'service_type' && key !== 'service_subtype') continue;
        let list = pool.get(key);
        if (!list) pool.set(key, list = []);
        list.push(...ownOptions(field));
      }
    }
    for (const [key, list] of pool) pool.set(key, distinct(list));
    pools.set(commands, pool);
  }
  return pool.get(role) ?? [];
}

export function headerOptions(field: Field, commands?: readonly Field[]): HeaderChoice[] {
  const role = field.packet_role;
  if (!isHeaderRole(role)) return [];
  const own = ownOptions(field);
  if (role === 'destination_address') {
    if (own.length || field.metadata?.destination_options_configured) return distinct(own);
    return defaults[role].map(option => ({ ...option }));
  }
  if (field.metadata?.header_options_configured) return distinct(own);
  const shared = commands ? sharedOptions(commands, role) : [];
  return distinct([...own, ...shared, ...defaults[role]]).map(option => ({ ...option }));
}
