/** Editor operations shared by the workbench and Host. No runtime state or decoder here. */
export type TelemetryDefinition = Record<string, any>;
export interface EditorIssue { index: number; telemetryId: string; message: string }
export type EditorOperation = { kind: 'insert'; index: number; definition: TelemetryDefinition } | { kind: 'delete'; index: number } | { kind: 'replace'; index: number; definition: TelemetryDefinition };
export interface ProtocolReferenceChange { originalIndex: number; oldId: string; newId: string; sourceIds: string[]; packetIds: string[] }
export interface EditorResult { definitions: TelemetryDefinition[]; issues: EditorIssue[]; referenceChanges: ProtocolReferenceChange[] }
const clone = <T>(v: T): T => structuredClone(v);
const sourceScope = (d: TelemetryDefinition) => JSON.stringify([...(d.sourceIds ?? [d.sourceId ?? d.identity?.sourceId ?? ''])].filter(Boolean).sort());
const scope = (d: TelemetryDefinition) => JSON.stringify([sourceScope(d), d.packetBindings ?? d.packetId ?? d.subsystem ?? '', d.routeIdentity ?? d.route ?? '']);
const start = (d: TelemetryDefinition) => Number(d.streamPosition ?? 0) * 8 + 7 - Number(d.streamBit ?? 7);
const isArray = (d:TelemetryDefinition) => String(d.dataType??'').endsWith('Array')||Number(d.elementCount)>1;
const width = (d: TelemetryDefinition) => isArray(d) ? Number(d.declaredLength??Number(d.elementCount)*Number(d.elementLength))*8 : Number(d.bitWidth) > 0 ? Number(d.bitWidth) : Number(d.declaredLength ?? 1) * 8;
export type ExactPosition = { byteOffset: number; bit: number };

function exactPositions(definition: TelemetryDefinition): ExactPosition[] {
  if (!Array.isArray(definition.positions)) return [];
  const positions = definition.positions as TelemetryDefinition[];
  if (!positions.every(position =>
    Number.isInteger(position?.byteOffset) && Number.isInteger(position?.bit)
    && position.byteOffset >= 0 && position.bit >= -1 && position.bit <= 7)) return [];
  return positions as ExactPosition[];
}

function isOrderedFloatByteSpan(definition: TelemetryDefinition) {
  const positions = exactPositions(definition);
  const byteLength = Number(definition.declaredLength ?? 0);
  if (definition.dataType !== 'Float32' || isArray(definition)
      || definition.isDerived || definition.isDerivedBitField
      || !Number.isInteger(byteLength) || byteLength <= 0
      || positions.length !== byteLength || positions.some(position => position.bit !== -1)) return false;
  const first = Number(definition.streamPosition);
  if (!Number.isInteger(first) || first < 0) return false;
  const littleEndian = definition.endianness === 'LittleEndian';
  return positions.every((position, index) =>
    position.byteOffset === first + (littleEndian ? byteLength - index - 1 : index));
}

// The decoder consumes explicit positions most-significant byte first. Only
// consecutive, whole-byte scalar Float32 fields have an unambiguous order.
export function float32PositionOrder(d: TelemetryDefinition) {
  const length = Number(d.declaredLength);
  if (d.dataType !== 'Float32' || ![2, 3, 4].includes(length) || (d.streamBit ?? 7) !== 7
      || (d.bitWidth && d.bitWidth !== length * 8) || d.positions?.length !== length) return;
  if (isOrderedFloatByteSpan({ ...d, endianness: 'BigEndian' })) return 'BigEndian';
  if (isOrderedFloatByteSpan({ ...d, endianness: 'LittleEndian' })) return 'LittleEndian';
}

/** Precise source bits remain authoritative until an explicit layout edit can safely replace them. */
export function hasPrecisePositions(definition: TelemetryDefinition): boolean {
  return Array.isArray(definition.positions) && definition.positions.length > 0
    && (exactPositions(definition).length !== definition.positions.length || !isOrderedFloatByteSpan(definition));
}

export function hasWholeBytePositions(definition: TelemetryDefinition): boolean {
  const positions = exactPositions(definition);
  return hasPrecisePositions(definition)
    && (positions.length !== definition.positions.length || positions.some(position => position.bit < 0));
}

function precisePositionsMatchLayout(positions: ExactPosition[], definition: TelemetryDefinition): boolean {
  const layout = explicitPositionLayout(positions);
  const bitWidth = Number(definition.bitWidth ?? 0);
  return !!layout && layout.streamPosition === Number(definition.streamPosition ?? -1)
    && layout.declaredLength === Number(definition.declaredLength ?? -1)
    && layout.streamBit === Number(definition.streamBit ?? 7)
    && (bitWidth <= 0 || layout.bitWidth === bitWidth);
}

export function explicitPositionLayout(positions: ExactPosition[]) {
  if (!positions.length || exactPositions({ positions }).length !== positions.length) return undefined;
  const usedBits = new Map<number, number>();
  let streamPosition = Infinity, lastByte = -1, bitWidth = 0;
  for (const { byteOffset, bit } of positions) {
    if (!Number.isSafeInteger(byteOffset)) return undefined;
    const mask = bit === -1 ? 255 : 1 << bit;
    const used = usedBits.get(byteOffset) ?? 0;
    if (used & mask) return undefined;
    usedBits.set(byteOffset, used | mask);
    streamPosition = Math.min(streamPosition, byteOffset);
    lastByte = Math.max(lastByte, byteOffset);
    bitWidth += bit === -1 ? 8 : 1;
  }
  const streamBit = 31 - Math.clz32(usedBits.get(streamPosition)!);
  return { streamPosition, streamBit, declaredLength: lastByte - streamPosition + 1, bitWidth };
}

function preservePrecisePositionLayout(original: TelemetryDefinition, edited: TelemetryDefinition): TelemetryDefinition {
  let originalPositions = exactPositions(original);
  const hasOriginalPositions = Array.isArray(original.positions) && original.positions.length > 0;
  const positionsChanged = JSON.stringify(original.positions ?? []) !== JSON.stringify(edited.positions ?? []);
  if (!hasOriginalPositions) {
    if (positionsChanged && Array.isArray(edited.positions) && edited.positions.length
        && !precisePositionsMatchLayout(exactPositions(edited), edited))
      throw new Error('新 positions 与遥测起始位置、物理跨度或位宽不一致。');
    return edited;
  }
  if (!originalPositions.length) {
    if (positionsChanged && precisePositionsMatchLayout(exactPositions(edited), edited)) return edited;
    const physicalFields = ['streamPosition', 'streamBit', 'declaredLength', 'bitWidth'];
    if (positionsChanged || physicalFields.some(key => original[key] !== edited[key]))
      throw new Error('原 positions 数据不完整，不能更改物理位置、跨度或位宽。');
    return edited;
  }

  const physicalFields = ['streamPosition', 'streamBit', 'declaredLength', 'bitWidth'];
  const physicalLayoutChanged = physicalFields.some(key => original[key] !== edited[key]);
  if (!positionsChanged && edited.endianness && original.endianness !== edited.endianness
      && float32PositionOrder({ ...edited, streamPosition: original.streamPosition })) {
    const order = float32PositionOrder(original);
    if (order && order !== edited.endianness) {
      originalPositions = originalPositions.slice().reverse();
      edited = { ...edited, positions: originalPositions };
    }
  }
  if (!physicalLayoutChanged && !positionsChanged) return edited;

  // The VTM editor treats a redundant full-byte Float32 positions list as its
  // byte span. Once that span is deliberately resized, remove the stale list.
  if (isOrderedFloatByteSpan(original) && edited.dataType === 'Float32'
      && !isArray(edited) && !positionsChanged
      && (original.declaredLength !== edited.declaredLength || original.bitWidth !== edited.bitWidth)) {
    const next = { ...edited };
    delete next.positions;
    return next;
  }

  if (positionsChanged) {
    if (!precisePositionsMatchLayout(exactPositions(edited), edited))
      throw new Error('精确 positions 与遥测起始位置、物理跨度或位宽不一致。');
    return edited;
  }

  const selectedWidth = originalPositions.reduce(
    (sum, position) => sum + (position.bit < 0 ? 8 : 1), 0);
  if (original.streamPosition !== edited.streamPosition
      || original.streamBit !== edited.streamBit) {
    if (original.bitWidth !== edited.bitWidth
        || original.declaredLength !== edited.declaredLength
        || (Number(original.bitWidth ?? 0) > 0 && Number(original.bitWidth) !== selectedWidth)) {
      throw new Error('该遥测使用精确 positions，不能同时改变位宽或物理跨度。请保留原布局。');
    }
    if (original.streamBit !== edited.streamBit && originalPositions.some(position => position.bit < 0))
      throw new Error('包含整字节 positions 的遥测不能单独改变起始位。');
    const delta = (Number(edited.streamPosition) - Number(original.streamPosition)) * 8
      + Number(original.streamBit ?? 7) - Number(edited.streamBit ?? 7);
    const translated: ExactPosition[] = [];
    for (const position of originalPositions) {
      if (position.bit < 0 && delta % 8 === 0) {
        const byteOffset = position.byteOffset + delta / 8;
        if (byteOffset < 0) throw new Error('精确 positions 不能平移到报文起点之前。');
        translated.push({ ...position, byteOffset });
        continue;
      }
      const bits = position.bit < 0 ? [7, 6, 5, 4, 3, 2, 1, 0] : [position.bit];
      for (const bit of bits) {
        const coordinate = position.byteOffset * 8 + 7 - bit + delta;
        if (coordinate < 0) throw new Error('精确 positions 不能平移到报文起点之前。');
        translated.push({ byteOffset: Math.floor(coordinate / 8), bit: 7 - coordinate % 8 });
      }
    }
    const firstByte = Math.min(...translated.map(position => position.byteOffset));
    const lastByte = Math.max(...translated.map(position => position.byteOffset));
    const next = { ...edited, positions: translated, declaredLength: lastByte - firstByte + 1 };
    if (!precisePositionsMatchLayout(translated, next))
      throw new Error('平移后的精确 positions 与遥测位布局不一致。');
    return next;
  }
  if (original.declaredLength !== edited.declaredLength || original.bitWidth !== edited.bitWidth)
    throw new Error('该遥测使用精确 positions，不能改变位宽或物理跨度。请保留原布局。');
  return edited;
}
export function telemetryInsertionStart(rows: TelemetryDefinition[], index: number, target: TelemetryDefinition, nextBit: boolean): number {
  const targetScope = scope(target);
  const preceding = rows.slice(0, index).reverse().find(row =>
    scope(row) === targetScope && !row.isDerived && !row.isDerivedBitField && Number(row.streamPosition) >= 0);
  const positions = preceding?.positions;
  const end = !preceding ? 0 : positions?.length
    ? Math.max(...positions.map((position: TelemetryDefinition) => Number(position.byteOffset) * 8 + (position.bit === -1 ? 8 : 8 - Number(position.bit))))
    : start(preceding) + width(preceding);
  return nextBit ? end : Math.ceil(end / 8) * 8;
}
export const telemetryOccupiedBits = width;
const idShape = (id: string) => /^(.*?)(\d+)(\D*)$/.exec(id);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function configuredIdFormat(metadata:TelemetryDefinition,definitions:TelemetryDefinition[],target:TelemetryDefinition) {
  if(!['telemetryIdFixedPrefix','telemetryIdNumberWidth','telemetryIdNumberStart','telemetryIdNumberEnd','telemetryIdPacketSequences','telemetryIdPacketSuffixes'].some(key=>key in metadata))return undefined;
  let prefix=String(metadata.telemetryIdFixedPrefix??'TMK');if(metadata.telemetryIdIncludesPacketNumber!==true){const legacy=/^(.*?)(\d+)$/.exec(prefix);if(legacy?.[1])prefix=legacy[1];}
  const width=Number(metadata.telemetryIdNumberWidth??3),start=Number(metadata.telemetryIdNumberStart??1),end=Number(metadata.telemetryIdNumberEnd??10**width-1);
  if(!Number.isInteger(width)||width<1||width>9||!Number.isInteger(start)||!Number.isInteger(end)||start<0||end<start||end>10**width-1)throw new Error('遥测 ID 数字起止范围与位数不匹配，请修复 ID 格式设置。');
  const packetName=(definition:TelemetryDefinition)=>String(definition.subsystem??definition.packetId??metadata.telemetryModel?.packets?.find((p:TelemetryDefinition)=>p.id===definition.packetBindings?.[0]?.packetId)?.name??metadata.telemetryIdDefaultPacket??'1').trim();
  const packet=packetName(target),names=[...new Set([...(metadata.packetOrder??[]),...definitions.map(packetName),packet].filter(Boolean))],override=metadata.telemetryIdPacketSequences?.[packet],sequence=override??Math.max(1,names.indexOf(packet)+1);
  if(!Number.isInteger(Number(sequence))||Number(sequence)<1||Number(sequence)>999999999)throw new Error(`分包 ${packet} 的 ID 分包序号无效。`);
  return {prefix:prefix+String(sequence),suffix:String(metadata.telemetryIdPacketSuffixes?.[packet]??metadata.telemetryIdFixedSuffix??''),width,start,end,packet};
}
export function nextTelemetryId(definitions:TelemetryDefinition[],metadata:TelemetryDefinition,target:TelemetryDefinition):string {
  const format=configuredIdFormat(metadata,definitions,target);
  if(format){const expression=new RegExp('^'+escape(format.prefix)+'(\\d{'+format.width+'})'+escape(format.suffix)+'$'),used=new Set<number>();for(const definition of definitions){const match=expression.exec(String(definition.id));if(match){const number=Number(match[1]);if(number>=format.start&&number<=format.end)used.add(number);}}let next=Math.max(format.start-1,...used)+1;if(next>format.end){next=format.start;while(next<=format.end&&used.has(next))next++;}if(next>format.end)throw new Error(`分包 ${format.packet} 的编号范围 ${format.start}～${format.end} 已用完，无法新增遥测。`);return format.prefix+String(next).padStart(format.width,'0')+format.suffix;}
  const sample=definitions.find(d=>scope(d)===scope(target))??target,shape=idShape(String(sample.id??'')),prefix=shape?.[1]??'TMK',suffix=shape?.[3]??'',width=shape?.[2].length??3,expression=new RegExp('^'+escape(prefix)+'(\\d+)'+escape(suffix)+'$');let next=0;for(const definition of definitions){const match=expression.exec(String(definition.id));if(match)next=Math.max(next,Number(match[1]));}return prefix+String(next+1).padStart(width,'0')+suffix;
}

/** A partial map is for unambiguous, single-source imports. Without it, renumber in table order. */
export function renumberTelemetryIds(input: TelemetryDefinition[], metadata: TelemetryDefinition, requested?: Map<string, string>) {
  const originals = clone(input);
  const definitions: TelemetryDefinition[] = [];
  for (const original of originals) {
    const definition = clone(original);
    definition.id = requested ? requested.get(original.id) ?? original.id : nextTelemetryId(definitions, metadata, original);
    definitions.push(definition);
  }
  if (requested && [originals, definitions].some(rows => new Set(rows.map(d => d.id)).size !== rows.length))
    throw Error('工作簿内有重复编号，无法确定遥测引用，请手动修改。');

  const changes: ProtocolReferenceChange[] = originals.flatMap((definition, originalIndex) => {
    const oldId = String(definition.id ?? '');
    const newId = String(definitions[originalIndex]?.id ?? '');
    return oldId && newId !== oldId
      ? [{ originalIndex, oldId, newId,
          sourceIds: [...(definition.sourceIds ?? [definition.sourceId ?? definition.identity?.sourceId ?? ''])],
          packetIds: definition.packetBindings?.map((binding: TelemetryDefinition) => String(binding.packetId))
            ?? [String(definition.packetId ?? definition.subsystem ?? '')] }]
      : [];
  });

  const oldIds = new Map<string, Set<string>>();
  for (const change of changes) {
    const ids = oldIds.get(change.oldId) ?? new Set<string>();
    ids.add(change.newId);
    oldIds.set(change.oldId, ids);
  }
  for (const [oldId, newIds] of oldIds) {
    if (newIds.size > 1) throw new Error('遥测 ID ' + oldId + ' 在多个分包中重复，无法安全重映射引用。请先消除重复 ID。');
  }

  const rewritten = definitions.map((definition, index) => {
    const source = sourceScope(originals[index]);
    const remap = requested ?? new Map<string, string>();
    if (!requested) for (const change of changes) {
      const candidates = originals.map((candidate, candidateIndex) => ({ candidate, candidateIndex }))
        .filter(item => String(item.candidate.id) === change.oldId && sourceScope(item.candidate) === source);
      if (candidates.length === 1 && candidates[0].candidateIndex === change.originalIndex)
        remap.set(change.oldId, change.newId);
      else if (candidates.length === 0 && oldIds.get(change.oldId)?.size === 1)
        remap.set(change.oldId, change.newId);
    }
    const next = clone(definition);
    for (const key of ['formula', 'conversion', 'sourceFieldId', 'signTelemetryId'])
      if (next[key] != null) next[key] = references(next[key], remap);
    if (requested && next.identity) next.identity.telemetryId = next.id;
    if (requested && next.decodeCondition && typeof next.decodeCondition === 'object')
      rewriteConditionIds(next.decodeCondition, remap);
    else if (next.decodeCondition != null) next.decodeCondition = references(next.decodeCondition, remap);
    return next;
  });
  const rewrittenMetadata = rewriteProtocolReferences(metadata, originals, changes);
  if (rewrittenMetadata.issues.length) throw new Error(rewrittenMetadata.issues.map(issue => issue.message).join('\n'));
  return { definitions: rewritten, metadata: rewrittenMetadata.metadata, referenceChanges: changes };
}
// A comparison literal may itself look like an ID. Only rewrite the referenced field.
function rewriteConditionIds(node: TelemetryDefinition, ids: Map<string, string>) {
  if (!node || typeof node !== 'object') return;
  if (ids.has(node.telemetryId)) node.telemetryId = ids.get(node.telemetryId);
  if (Array.isArray(node.children)) node.children.forEach(child => rewriteConditionIds(child, ids));
}
const referencePatterns = new WeakMap<Map<string, string>, RegExp | null>();
function references(value: unknown, ids: Map<string, string>): unknown {
  if (typeof value === 'string') {
    if (!referencePatterns.has(ids)) { const alternatives = [...ids.keys()].sort((a, b) => b.length - a.length).map(escape); referencePatterns.set(ids, alternatives.length ? new RegExp(`(?<![A-Za-z0-9_])(?:${alternatives.join('|')})(?![A-Za-z0-9_])`, 'g') : null); }
    const pattern = referencePatterns.get(ids); return pattern ? value.replace(pattern, match => ids.get(match)!) : value;
  }
  if (Array.isArray(value)) return value.map(v => references(v, ids));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, references(v, ids)]));
  return value;
}
function movePosition(d: TelemetryDefinition, delta: number) {
  const previous = start(d), next = previous + delta; if (next < 0) throw new Error('联动位置不能小于零。');
  const aligned = d.sourceFieldId && next % 8 ? delta < 0 ? Math.floor(next / 8) * 8 : Math.ceil(next / 8) * 8 : next;
  const actual = aligned - previous; d.streamPosition = Math.floor(aligned / 8); d.streamBit = 7 - aligned % 8;
  if (Array.isArray(d.positions) && d.positions.length) {
    d.positions = d.positions.flatMap((p: TelemetryDefinition) => {
      if (p.bit === -1 && actual % 8 === 0)
        return [{ ...p, byteOffset: p.byteOffset + actual / 8 }];
      const bits = p.bit === -1 ? [7, 6, 5, 4, 3, 2, 1, 0] : [p.bit];
      return bits.map(bit => {
        const absolute = p.byteOffset * 8 + 7 - bit + actual;
        if (absolute < 0) throw new Error('精确 positions 不能联动到报文起点之前。');
        return { ...p, byteOffset: Math.floor(absolute / 8), bit: 7 - absolute % 8 };
      });
    });
    const byteOffsets = d.positions.map((position: TelemetryDefinition) => Number(position.byteOffset));
    d.declaredLength = Math.max(...byteOffsets) - Math.min(...byteOffsets) + 1;
  } else {
    d.declaredLength = Math.ceil((aligned % 8 + width(d)) / 8);
  }
}
export function applyEditorOperation(input: TelemetryDefinition[], operation: EditorOperation, autoUpdateFollowing: boolean, metadata:TelemetryDefinition = {}): EditorResult {
  const rows = clone(input), index = operation.index;
  if (!Number.isInteger(index) || index < 0 || index > rows.length || operation.kind !== 'insert' && index === rows.length) throw new Error('无效遥测行。');
  const old = rows[index];
  let target = operation.kind === 'delete' ? old : clone(operation.definition);
  const targetScope = scope(target), oldScope = old ? scope(old) : targetScope;
  if(operation.kind==='replace'&&isArray(target)&&(target.elementCount!==old.elementCount||target.elementLength!==old.elementLength)) {
    const count=Number(target.elementCount??1),elementLength=Number(target.elementLength)>0?Number(target.elementLength):Number(old.elementLength)>0?Number(old.elementLength):Number(old.declaredLength)/Number(old.elementCount??1);
    if(Number.isInteger(count)&&count>0&&Number.isInteger(elementLength)&&elementLength>0)target.declaredLength=count*elementLength;
  }
  if (operation.kind === 'replace') target = preservePrecisePositionLayout(old, target);
  if (operation.kind !== 'delete') {
    target.id = String(target.id ?? '').trim(); if (!target.id) throw new Error('遥测 ID 不能为空。');
    if (operation.kind === 'insert' && rows.some(d => d.id === target.id && scope(d) === targetScope)) {
      if(configuredIdFormat(metadata,rows,target))target.id=nextTelemetryId(rows,metadata,target);
      else {
      const shape = idShape(target.id), used = new Set(rows.filter(d => scope(d) === targetScope).map(d => String(d.id)));
      let n = shape ? Number(shape[2]) : 1; const suffix = shape?.[3] ?? '', prefix = shape?.[1] ?? target.id + '_', pad = shape?.[2].length ?? 1;
      while (used.has(prefix + String(n).padStart(pad, '0') + suffix)) n++; target.id = prefix + String(n).padStart(pad, '0') + suffix;
      }
    }
  }
  const originalEntries = rows.map((definition, originalIndex) => ({ definition, originalIndex, originalId: String(definition.id), originalScope: scope(definition) }));
  let entries = [...originalEntries];
  if (operation.kind === 'insert') entries.splice(index, 0, { definition: target, originalIndex: -1, originalId: '', originalScope: targetScope });
  else if (operation.kind === 'delete') entries.splice(index, 1);
  else entries[index] = { ...entries[index], definition: target };
  if (autoUpdateFollowing) {
    const delta = operation.kind === 'insert' ? width(target) : operation.kind === 'delete' ? -width(old) : oldScope === targetScope ? width(target) - width(old) : 0;
    const minimum = operation.kind === 'insert' ? start(target) : start(old) + width(old);
    for (let i = operation.kind === 'delete' ? index : index + 1; i < entries.length; i++) { const d = entries[i].definition; if (scope(d) !== targetScope || d.isDerived || d.isDerivedBitField || d.streamPosition == null || start(d) < minimum) continue; if (delta) movePosition(d, delta); }
    if (operation.kind === 'insert' || operation.kind === 'delete') {
      const format=configuredIdFormat(metadata,input,target);
      if(format){const affected=entries.filter(e=>scope(e.definition)===targetScope&&!e.definition.isDerivedBitField);if(affected.length>format.end-format.start+1)throw new Error(`分包 ${format.packet} 的编号范围不足：需要 ${affected.length} 个编号，当前仅有 ${format.end-format.start+1} 个。`);let number=format.start+entries.slice(0,index).filter(e=>scope(e.definition)===targetScope&&!e.definition.isDerivedBitField).length;for(let i=index;i<entries.length;i++){const d=entries[i].definition;if(scope(d)!==targetScope||d.isDerivedBitField)continue;if(number>format.end)throw new Error(`分包 ${format.packet} 的编号超出结束值 ${format.end}。`);d.id=format.prefix+String(number++).padStart(format.width,'0')+format.suffix;}}
      else {
      const anchor = operation.kind === 'delete' ? String(old.id) : String((input[index] ?? target).id), shape = idShape(anchor);
      if (shape) { let n = Number(shape[2]); const pad = shape[2].length;
        for (let i = index; i < entries.length; i++) { const d = entries[i].definition; if (scope(d) !== targetScope || d.isDerivedBitField) continue; d.id = shape[1] + String(n++).padStart(pad, '0') + shape[3]; }
      }
      }
    }
  }
  const maps = new Map<string, Map<string, string>>();
  for (const entry of entries) if (entry.originalIndex >= 0 && entry.originalId !== String(entry.definition.id)) { if (!maps.has(entry.originalScope)) maps.set(entry.originalScope, new Map()); maps.get(entry.originalScope)!.set(entry.originalId, String(entry.definition.id)); }
  if (operation.kind === 'delete') { if (!maps.has(oldScope)) maps.set(oldScope, new Map()); maps.get(oldScope)!.set(String(old.id), '__deleted__' + String(old.id)); }
  const originalsById = new Map<string, typeof originalEntries>();
  for (const entry of originalEntries) { if (!originalsById.has(entry.originalId)) originalsById.set(entry.originalId, []); originalsById.get(entry.originalId)!.push(entry); }
  const remapsByScope = new Map<string, Map<string, string>>();
  const issues: EditorIssue[] = [];
  entries = entries.map((entry, resultIndex) => {
    const d = entry.definition; if (d.identity) d.identity = { ...d.identity, telemetryId: String(d.id) }; let remap = remapsByScope.get(entry.originalScope);
    // String formula identifiers can cross packets. Resolve them through the
    // original definitions before any IDs are reused by insertion/deletion.
    if (!remap) {
      remap = new Map(maps.get(entry.originalScope) ?? []);
      for (const [changedScope, changedIds] of maps) for (const [oldId, newId] of changedIds) {
        if (remap.has(oldId)) continue;
        const candidates = originalsById.get(oldId) ?? [], sameSource = candidates.filter(e => sourceScope(e.definition) === sourceScope(d));
        const resolved = sameSource.length === 1 ? sameSource[0] : candidates.length === 1 ? candidates[0] : undefined;
        if (resolved?.originalScope === changedScope) remap.set(oldId, newId);
      }
      remapsByScope.set(entry.originalScope, remap);
    }
    for (const key of ['formula', 'conversion', 'sourceFieldId', 'signTelemetryId', 'decodeCondition']) if (d[key] != null) d[key] = references(d[key], remap);
    if (JSON.stringify(d).includes('__deleted__')) issues.push({ index: resultIndex, telemetryId: String(d.id), message: `遥测 ${d.id} 引用了已删除的遥测 ${old?.id}，请修复公式或条件引用。` });
    return entry;
  });
  const seen = new Set<string>(); entries.forEach((e, i) => { const key = scope(e.definition) + String(e.definition.id); if (seen.has(key)) issues.push({ index: i, telemetryId: String(e.definition.id), message: '同一来源、分包和路由中的遥测 ID 重复。' }); seen.add(key); });
  const byOriginalIndex = new Map(entries.filter(e=>e.originalIndex>=0).map(e=>[e.originalIndex,e]));
  const referenceChanges: ProtocolReferenceChange[] = originalEntries.flatMap(original => {
    const current = byOriginalIndex.get(original.originalIndex), newId = current ? String(current.definition.id) : '__deleted__' + original.originalId;
    return newId !== original.originalId ? [{ originalIndex: original.originalIndex, oldId: original.originalId, newId, sourceIds: [...(original.definition.sourceIds ?? [original.definition.sourceId ?? original.definition.identity?.sourceId ?? ''])], packetIds: original.definition.packetBindings?.map((b: TelemetryDefinition) => String(b.packetId)) ?? [String(original.definition.packetId ?? original.definition.subsystem ?? '')] }] : [];
  });
  return { definitions: entries.map(e => e.definition), issues, referenceChanges };
}
/** Only condition reference fields are rewritten; labels, descriptions and comparison values are preserved. */
export function rewriteProtocolReferences(input: TelemetryDefinition, before: TelemetryDefinition[], changes: ProtocolReferenceChange[]): { metadata: TelemetryDefinition; issues: EditorIssue[] } {
  const metadata = clone(input), issues: EditorIssue[] = [], originalIds = new Map<string, number[]>();
  before.forEach((d,index) => { const id=String(d.id); if(!originalIds.has(id))originalIds.set(id,[]);originalIds.get(id)!.push(index); });
  const changedByIndex = new Map(changes.map(change => [change.originalIndex,change]));
  const condition = (node: TelemetryDefinition, sourceId?: string, packetId?: string): TelemetryDefinition => {
    if(!node||typeof node!=='object')return node;const next={...node};
    if(typeof node.telemetryId==='string') {
      let candidates = originalIds.get(node.telemetryId)??[];
      if(candidates.length>1&&sourceId)candidates=candidates.filter(index=>{const d=before[index];return (d.sourceIds??[d.sourceId??d.identity?.sourceId??'']).includes(sourceId);});
      if(candidates.length>1&&packetId)candidates=candidates.filter(index=>{const d=before[index];return (d.packetBindings?.map((b:TelemetryDefinition)=>b.packetId)??[d.packetId??d.subsystem??'']).includes(packetId);});
      const changed=candidates.map(index=>changedByIndex.get(index)).filter((v):v is ProtocolReferenceChange=>!!v), identities=new Set(changed.map(c=>c.newId));
      if(candidates.length===1&&changed.length===1||changed.length===candidates.length&&identities.size===1) {next.telemetryId=changed[0].newId;if(next.telemetryId.startsWith('__deleted__'))issues.push({index:-1,telemetryId:node.telemetryId,message:`分包条件引用了已删除的遥测 ${node.telemetryId}，请修复条件。`});}
      else if(changed.length)issues.push({index:-1,telemetryId:node.telemetryId,message:`分包条件中的遥测 ${node.telemetryId} 在多个来源中存在，无法确定重映射目标，请明确修复条件。`});
    }
    if(Array.isArray(node.children))next.children=node.children.map((child:TelemetryDefinition)=>condition(child,sourceId,packetId));return next;
  };
  const rewrite = (document:TelemetryDefinition, sourceId?:string) => {
    if(document.conditionDefinitions)document.conditionDefinitions=Object.fromEntries(Object.entries(document.conditionDefinitions).map(([id,node])=>[id,condition(node as TelemetryDefinition,sourceId)]));
    if(document.packetConditions)document.packetConditions=Object.fromEntries(Object.entries(document.packetConditions).map(([packet,node])=>[packet,condition(node as TelemetryDefinition,sourceId,packet)]));
    if(document.telemetryModel?.packets)document.telemetryModel={...document.telemetryModel,packets:document.telemetryModel.packets.map((packet:TelemetryDefinition)=>({...packet,...(packet.condition?{condition:condition(packet.condition,sourceId,packet.id)}:{})}))};
    if(document.sources)document.sources=document.sources.map((source:TelemetryDefinition)=>({...source,protocol:rewrite({...source.protocol},source.sourceId)}));return document;
  };
  return {metadata:rewrite(metadata),issues};
}
