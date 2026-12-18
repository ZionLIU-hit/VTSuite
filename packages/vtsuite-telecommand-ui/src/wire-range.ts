// Each interval is inclusive. Several ZLQ bit fields share the same wire bytes.
type Part = [number, number, string];
const tw2: Part[] = [
  [0, 1, '包识别'], [2, 3, '包序列控制'], [4, 5, '包长度'], [6, 6, '块类型'], [7, 7, '有效长度'],
];
const zlq: Part[] = [
  [0, 1, '包识别（版本、类型、标志、APID）'], [2, 3, '序列标志与包序列计数'], [4, 5, '包数据长度'],
  [6, 6, 'PUS 版本与标志位'], [7, 7, '业务类型'], [8, 8, '业务子类型'], [9, 9, '包计数器'],
  [10, 11, '空闲与第二个 APID'], [12, 13, '源地址'], [14, 15, '目的地址'],
];
type Field = Record<string, any>;
export function wireFieldOptions(format: string, includeHeader: boolean, fields: { field: Field; index: number }[],
  before: number, rule?: Field) {
  const labels: Record<string, string> = Object.create(null);
  const names: string[] = [];
  const parts = format === 'zlq' ? zlq : format === 'tw2' && includeHeader ? tw2 : [];
  const fieldNames = new Set(fields.map(({field}) => String(field.name ?? '').trim()));
  for (const [first, last, title] of parts) {
    const key = '@' + format + ':' + first + '-' + last;
    if (fieldNames.has(key)) continue;
    names.push(key);
    labels[key] = '帧头 · ' + title + ' [' + first + (last === first ? '' : '–' + last) + ']';
    // Keep an existing protocol's named header reference intact on reopen.
    if (format === 'zlq' && rule) for (const { field } of fields) {
      if (!field.packet_role || field.packet_role === 'packet_checksum' ||
          ![rule.start_field, rule.end_field].includes(field.name) || Math.floor(field.packet_bit_offset / 8) !== first) continue;
      names.push(field.name);
      labels[field.name] = '帧头 · ' + (field.description || field.name);
    }
  }
  for (const { field, index } of fields) {
    if (index >= before || field.packet_role) continue;
    const name = String(field.name ?? '').trim();
    if (name) names.push(name);
  }
  return { fieldNames: [...new Set(names)], fieldLabels: labels };
}
