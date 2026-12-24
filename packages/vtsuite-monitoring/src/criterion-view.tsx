import React from 'react';
import { criteriaSummary, type Json } from './model.js';

// Local definitions may be shared across many criteria. A stored name also
// works while a remote protocol has only loaded a subset of its definitions.
const names = new WeakMap<Json[], Map<string, string>>();
export function variableName(definitions: Json[], id: string, saved?: string): string {
  if (!id) return saved || '未选择';
  let lookup = names.get(definitions);
  if (!lookup) {
    lookup = new Map();
    for (const d of definitions) {
      const key = d.id ?? d.telemetryId;
      const name = d.name || d.displayName;
      if (key && name && name !== key && !lookup.has(key)) lookup.set(key, name);
    }
    names.set(definitions, lookup);
  }
  return lookup.get(id) || saved || id;
}

export function criterionView(c: Json, definitions: Json[]) {
  const ids: string[] = c.calculation?.telemetry_ids ?? [c.telemetry_id];
  const labels = ids.map(id => variableName(definitions, id, c.calculation ? undefined : c.telemetry_name));
  const detail = ids.filter((id, i) => id && id !== labels[i]).join('、');
  const name = labels.join('、');
  const summary = criteriaSummary(c.calculation
    ? { ...c, calculation: { ...c.calculation, telemetry_ids: labels } }
    : { ...c, telemetry_name: name });
  return { name, detail, summary, title: detail ? summary + ' · ' + detail : summary };
}

export function WithId({ text, detail }: { text: string; detail?: string }) {
  return <>{text}{detail && detail !== text && <small className="vtsm-variable-id"> · {detail}</small>}</>;
}
