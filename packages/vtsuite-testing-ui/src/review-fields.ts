import { asJson, textOf, type FrozenCommand, type Json, type Payload } from './model.js';
import type { TcRead } from './command-fields.js';

// A review owns its cache. Even repeated steps in "expand all" read each field page once.
export function reviewFieldLoader(read: TcRead) {
  const cache = new Map<string, Promise<Json[]>>();
  let abort = new AbortController();
  // Bound the number of model reads even when a long review is expanded in one click.
  const lanes = Array.from({ length: 4 }, () => Promise.resolve());
  let cursor = 0;
  async function describe(protocolResourceId: string, commandId: string, version: string, signal: AbortSignal) {
    const fields: Json[] = [];
    let fieldOffset = 0;
    for (;;) {
      if (signal.aborted) return [];
      const response = await read('tc.command.describe', { protocolResourceId, commandId, fieldOffset, fieldLimit: 1000 }, signal);
      if (signal.aborted) return [];
      if (!version) version = textOf(response.protocolVersion);
      if (version && response.protocolVersion !== version)
        throw Error('协议版本已变化，仅显示原参数值');
      const parameters = asJson(response.definition).parameters;
      if (Array.isArray(parameters)) fields.push(...parameters);
      const next = response.nextFieldOffset;
      if (typeof next !== 'number' || next <= fieldOffset) return fields;
      fieldOffset = next;
    }
  }
  return {
    load(protocol: string, command: string, version: string) {
      const key = JSON.stringify([protocol, command, version]);
      let pending = cache.get(key);
      if (!pending) {
        if (abort.signal.aborted) abort = new AbortController();
        const lane = cursor++ % lanes.length, signal = abort.signal;
        pending = lanes[lane].then(() => describe(protocol, command, version, signal));
        cache.set(key, pending);
        lanes[lane] = pending.then(() => {}, () => {
          if (cache.get(key) === pending) cache.delete(key);
        });
      }
      return pending;
    },
    dispose() { abort.abort(); cache.clear(); },
  };
}
export type ReviewLoader = ReturnType<typeof reviewFieldLoader>;

type Parameter = { name: string; value: string; hex?: string };
function parameter(name: string, raw: unknown, field?: Json): Parameter {
  const value = textOf(raw) || '未填写';
  const label = Array.isArray(field?.input_options)
    && field.input_options.find(option => textOf(option?.value) === value)?.label;
  if (label) return { name, value: label + ' (' + value + ')' };
  // A sign, fractional value or opaque hex block does not imply a wire width.
  if ((typeof raw !== 'number' && typeof raw !== 'string') || !/^(?:0|[1-9]\d*|0x[\da-f]+)$/i.test(value)
    || /hex|字节流|字符串|文本|float/i.test(textOf(field?.input_type))) return { name, value };
  const n = Number(value);
  if (!Number.isSafeInteger(n)) return { name, value };
  return { name, value: String(n), hex: '0x' + n.toString(16).toUpperCase().padStart(2, '0') };
}

export function reviewParameters(payload: Payload, commands: FrozenCommand[], fields: Json[], skip?: string) {
  const memory = ['memory_write', 'firmware_memory'].includes(payload.command_source ?? '');
  const binary = ['bin', 'bin_artifact'].includes(payload.command_source ?? '');
  const values: Json = binary ? {} : memory ? asJson(payload.header_parameters)
    : { ...payload.parameters, ...(commands.length === 1 ? asJson(commands[0].parameters) : {}) };
  const rows: Parameter[] = [], notes = new Set<string>(), seen = new Set<string>();
  for (const field of fields) {
    const key = textOf(field.name);
    if (!key || key === skip || seen.has(key)) continue;
    seen.add(key);
    if (field.input_type === '校验和' || field.packet_role === 'packet_checksum') notes.add('校验和自动计算');
    else if (field.input_type === '自动长度') notes.add('长度自动计算');
    else if (field.packet_field_automatic) notes.add(key + '自动计算');
    else if (Object.hasOwn(values, key)) rows.push(parameter(key, values[key], field));
    else if (field.input_mode === 'fixed') rows.push(parameter(key, field.fixed_value, field));
  }
  for (const [key, value] of Object.entries(values))
    if (key !== skip && !seen.has(key)) rows.push(parameter(key, value));
  if (memory) for (const input of (Array.isArray(payload.addresses) ? payload.addresses : payload.memory_writes ?? [])) {
    const write=asJson(input.manualBlock ?? input);
    rows.push(parameter(textOf(write.qualifiedName || write.address || write.symbolId),
      Array.isArray(write.values)?write.values.join(', '):write.value));
  }
  return { rows, notes: [...notes] };
}
