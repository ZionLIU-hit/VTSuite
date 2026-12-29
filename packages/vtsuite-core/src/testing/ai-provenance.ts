import type { Json } from './step.js';

export type AiProvenanceStatus = 'generated' | 'modified';

export interface AiProvenanceItem {
  status: AiProvenanceStatus;
  reviewed?: boolean;
  source?: string;
  location?: string;
  reason?: string;
  pending?: string;
  blocking?: boolean;
}

export interface AiProvenance {
  generator?: string;
  generated_at?: string;
  items: Record<string, AiProvenanceItem>;
}

export interface AiProvenanceSummary {
  total: number;
  unreviewed: number;
  blockingUnreviewed: number;
  blockingKeys: string[];
  generator: string;
}

const asRecord = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};

const cleanText = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

function normalizeItem(raw: unknown): AiProvenanceItem | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Json;
  const status: AiProvenanceStatus = obj.status === 'modified' ? 'modified' : 'generated';
  const source = cleanText(obj.source);
  const location = cleanText(obj.location);
  const reason = cleanText(obj.reason ?? obj.rationale);
  const pending = cleanText(obj.pending);
  const blocking = obj.blocking === true;
  const reviewed = obj.reviewed === true;
  return {
    status,
    ...(reviewed ? { reviewed: true } : { reviewed: false }),
    ...(source ? { source } : {}),
    ...(location ? { location } : {}),
    ...(reason ? { reason } : {}),
    ...(pending ? { pending } : {}),
    ...(blocking ? { blocking: true } : {}),
  };
}

export function readAiProvenance(spec?: Json | null): AiProvenance | undefined {
  if (!spec || typeof spec !== 'object') return undefined;
  const raw = asRecord(spec.ai_provenance);
  const rawItems = asRecord(raw.items);
  const items: Record<string, AiProvenanceItem> = {};
  for (const [key, value] of Object.entries(rawItems)) {
    const trimmed = key.trim();
    if (!trimmed) continue;
    const item = normalizeItem(value);
    if (item) items[trimmed] = item;
  }
  if (!Object.keys(items).length) return undefined;
  const generator = cleanText(raw.generator);
  const generated_at = cleanText(raw.generated_at);
  return {
    ...(generator ? { generator } : {}),
    ...(generated_at ? { generated_at } : {}),
    items,
  };
}

export function aiItemOf(spec: Json | undefined | null, key: string): AiProvenanceItem | undefined {
  if (!key) return undefined;
  return readAiProvenance(spec)?.items[key];
}

export function hasAiProvenance(spec?: Json | null): boolean {
  return !!readAiProvenance(spec);
}

export function aiBadgeText(item: AiProvenanceItem): string {
  if (item.reviewed) return 'AI·已核';
  return item.status === 'modified' ? 'AI改' : 'AI';
}

function activeKeysOf(spec?: Json | null): Set<string> {
  const keys = new Set<string>(['$', 'end_strategy']);
  if (!spec || typeof spec !== 'object') return keys;
  if (Array.isArray(spec.phases)) {
    for (const raw of spec.phases) {
      const id = cleanText(asRecord(raw).phase_id);
      if (id) keys.add(id);
    }
  }
  if (Array.isArray(spec.steps)) {
    for (const raw of spec.steps) {
      const id = cleanText(asRecord(raw).step_id);
      if (id) keys.add(id);
    }
  }
  const profile = asRecord(asRecord(spec.monitoring_snapshot).profile);
  if (Array.isArray(profile.groups)) {
    for (const group of profile.groups) {
      const rules = asRecord(group).rules;
      if (!Array.isArray(rules)) continue;
      for (const rule of rules) {
        const id = cleanText(asRecord(rule).rule_id);
        if (id) keys.add(id);
      }
    }
  }
  return keys;
}

export function summarizeAiProvenance(spec?: Json | null): AiProvenanceSummary {
  const prov = readAiProvenance(spec);
  if (!prov) {
    return { total: 0, unreviewed: 0, blockingUnreviewed: 0, blockingKeys: [], generator: '' };
  }
  const active = activeKeysOf(spec);
  let total = 0;
  let unreviewed = 0;
  const blockingKeys: string[] = [];
  for (const [key, item] of Object.entries(prov.items)) {
    if (!active.has(key)) continue;
    total++;
    if (!item.reviewed) {
      unreviewed++;
      if (item.blocking) blockingKeys.push(key);
    }
  }
  return {
    total,
    unreviewed,
    blockingUnreviewed: blockingKeys.length,
    blockingKeys,
    generator: prov.generator ?? '',
  };
}

export function markAiItemReviewed<T extends Json>(spec: T, key: string, reviewed = true): T {
  const prov = readAiProvenance(spec);
  if (!prov || !key || !prov.items[key]) return spec;
  const current = prov.items[key];
  if (!!current.reviewed === reviewed) return spec;
  return {
    ...spec,
    ai_provenance: {
      ...prov,
      items: {
        ...prov.items,
        [key]: { ...current, reviewed },
      },
    },
  };
}

export function markAllAiReviewed<T extends Json>(
  spec: T,
  options?: { includeBlocking?: boolean },
): T {
  const prov = readAiProvenance(spec);
  if (!prov) return spec;
  const includeBlocking = options?.includeBlocking ?? true;
  let changed = false;
  const items: Record<string, AiProvenanceItem> = {};
  for (const [key, item] of Object.entries(prov.items)) {
    if (!item.reviewed && (includeBlocking || !item.blocking)) {
      items[key] = { ...item, reviewed: true };
      changed = true;
    } else {
      items[key] = item;
    }
  }
  if (!changed) return spec;
  return {
    ...spec,
    ai_provenance: {
      ...prov,
      items,
    },
  };
}

export function extractAiProvenanceFromImport(
  root: Json,
  source: Json,
  idMap: Map<string, string>,
): AiProvenance | undefined {
  const nativeProv = readAiProvenance(source);
  const reviewNotes = asRecord(asRecord(root.review).notes);
  const merged: Record<string, AiProvenanceItem> = {};

  for (const [rawKey, rawValue] of Object.entries(reviewNotes)) {
    const key = rawKey.trim();
    if (!key) continue;
    const item = normalizeItem(rawValue);
    if (!item) continue;
    const mapped = idMap.get(key) ?? key;
    merged[mapped] = item;
  }

  if (nativeProv) {
    for (const [key, item] of Object.entries(nativeProv.items)) {
      const mapped = idMap.get(key) ?? key;
      merged[mapped] = item;
    }
  }

  if (!Object.keys(merged).length) return undefined;
  const generator = nativeProv?.generator || (Object.keys(reviewNotes).length ? 'offline-ai' : '');
  const generated_at = nativeProv?.generated_at || '';
  return {
    ...(generator ? { generator } : {}),
    ...(generated_at ? { generated_at } : {}),
    items: merged,
  };
}
