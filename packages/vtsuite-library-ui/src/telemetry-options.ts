type Definition = Record<string, any>;

// Protocol sets add source/ID and source.ID aliases. The namespace may use
// underscores in place of UUID hyphens. Keep those values for binding only.
const internal = /__vtm_source_|[0-9a-f]{8}(?:[-_][0-9a-f]{4}){3}[-_][0-9a-f]{12}|[0-9a-f]{32,}/i;
export function telemetryOptionText(value: unknown) {
  const text = String(value ?? '').trim();
  return internal.test(text) ? '' : text;
}

export function telemetryOptionId(d: Definition, bindingId?: string) {
  const id = String(bindingId ?? d.id ?? d.telemetryId ?? d.identity?.telemetryId ?? '').trim();
  return telemetryOptionText(id) || telemetryOptionText(d.originalId)
    || telemetryOptionText(id.match(/^__vtm_source_\d+_[0-9a-f]+__(.+)$/i)?.[1]);
}

export function telemetryOptionDetails(d: Definition) {
  return [d.variableName, d.sourceSymbol, d.originalId, d.subsystem, d.packetName, d.sourceName,
    ...(Array.isArray(d.aliases) ? d.aliases : [])].map(telemetryOptionText).filter(Boolean);
}

// Suppress packet checksum fields in broad searches (e.g. "80") without
// preventing deliberate lookup by their exact code or by name.
export function includeTelemetryOption(id: string, name: string, term: string) {
  return !/校验和|check[_ -]?sum/i.test(name) || term === id.toLocaleLowerCase()
    || /校验|check[_ -]?sum/i.test(term);
}

// Match before applying either the local or the detached-window result limit.
// Return the original objects so remember(), enum data and packet refs survive.
export function criterionTelemetryOptions(definitions: Definition[], query: string, limit = 100) {
  const term = query.trim().toLocaleLowerCase();
  if (!term) return [];
  const words = term.split(/\s+/u);
  type Option = { definition: Definition; id: string; name: string; detail: string };
  const buckets: Option[][] = [[], [], [], []];
  for (const d of definitions) {
    if (!(d.id ?? d.telemetryId ?? d.identity?.telemetryId)) continue;
    const id = telemetryOptionId(d);
    const name = telemetryOptionText(d.name) || telemetryOptionText(d.displayName);
    if (!includeTelemetryOption(id, name, term)) continue;
    const names = [id, name, telemetryOptionText(d.displayName), telemetryOptionText(d.variableName)].map(s => s.toLocaleLowerCase());
    const primary = names.slice(0, 3).join(' ');
    const extras = [...telemetryOptionDetails(d), telemetryOptionText(d.sourceId), telemetryOptionText(d.packetId)];
    const matched = new Set<string>();
    if (!words.every(word => {
      if (primary.includes(word)) return true;
      const field = extras.find(text => text.toLocaleLowerCase().includes(word));
      if (!field) return false;
      matched.add(field);
      return true;
    })) continue;
    const rank = names[0] === term ? 0 : names.includes(term) ? 1 : names.some(s => s.startsWith(term)) ? 2 : 3;
    if (buckets[rank].length < limit) buckets[rank].push({ definition: d, id, name, detail: [...matched].join(' · ') });
  }
  return buckets.flat().slice(0, limit);
}
