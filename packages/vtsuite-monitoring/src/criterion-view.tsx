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

/** Display the stored operation without parsing or reordering its operands. */
export function calculationExpression(calculation: Json, definitions: Json[]): string {
  const ids: string[] = calculation.telemetry_ids ?? [];
  const names = ids.map(id => variableName(definitions, id));
  const seen = new Set<string>(), duplicates = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  const args = names.map((name,i) => duplicates.has(name) ? ids[i] : name);
  const a = args[0] || 'A', b = args[1] || 'B';
  const list = args.length ? args.join(', ') : 'A, B';
  switch (calculation.method) {
    case 'DIFFERENCE': return a + ' − ' + b;
    case 'SUM': return args.length ? args.join(' + ') : 'A + B';
    case 'ABS': return 'abs(' + a + ')';
    case 'NORM': return 'norm(' + list + ')';
    case 'MAX': return 'max(' + list + ')';
    case 'MIN': return 'min(' + list + ')';
    case 'SPREAD': return args.length <= 2 ? 'abs(' + a + ' − ' + b + ')' : 'max(' + list + ') − min(' + list + ')';
    default: return calculation.method + '(' + list + ')';
  }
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
