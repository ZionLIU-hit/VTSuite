import React from 'react';
import { telemetryIdentity, type Atom, type Expectation, type Json } from './model.js';
import { atomsOf } from './review-text.js';
import { telemetryCatalog, type ShelfItem } from './resource-focus.js';

export const ReviewDefinitions = React.createContext<Json[]>([]);
const catalogs = new WeakMap<Json[], Map<string, ShelfItem[]>>();

export function telemetryLabel(atom: Atom, definitions: Json[]) {
  const ref = telemetryIdentity(atom);
  // Imported criteria may contain a canonical source/packet/id string.
  const qualified = !ref.sourceId && !ref.packetId && /^([^/]+)\/([^/]*)\/(.+)$/.exec(ref.telemetryId);
  const { telemetryId: id, sourceId, packetId } = qualified
    ? { sourceId: qualified[1], packetId: qualified[2], telemetryId: qualified[3] } : ref;
  let map = catalogs.get(definitions);
  if (!map) {
    map = new Map();
    for (const row of telemetryCatalog(definitions)) {
      const rows = map.get(row.id);
      if (rows) rows.push(row);
      else map.set(row.id, [row]);
    }
    catalogs.set(definitions, map);
  }
  const rows = map.get(id) ?? [];
  const matches = rows.filter(({definition: {identity}}) => {
    const ref = identity as ReturnType<typeof telemetryIdentity>;
    return (!sourceId || sourceId === ref.sourceId) && (!packetId || packetId === ref.packetId);
  });
  const row = matches.length === 1 ? matches[0] : undefined;
  const name = row?.name || (typeof atom.telemetry_name === 'string' ? atom.telemetry_name : '');
  const detail = rows.length > 1 ? row?.detail : '';
  return { primary: name || id || '待选遥测', secondary: [name && name !== id && id, detail].filter(Boolean).join(' · ') };
}

// Review may resolve legacy IDs from the active catalog. A run uses its frozen labels only.
export function CriterionLine({ group, index, text }: { group?: Expectation | null; index: number; text: string }) {
  const definitions = React.useContext(ReviewDefinitions);
  const atoms = atomsOf(group);
  const atom = atoms[index - (atoms.length > 1 ? 1 : 0)];
  if (!atom || atom.kind === 'FORMULA' || atom.expression != null) return <>{text}</>;
  const id = telemetryIdentity(atom).telemetryId.replace(/^[^/]+\/[^/]*\/(?=.)/, '');
  const { primary, secondary } = telemetryLabel(atom, definitions);
  if (!id || !secondary || !(text.startsWith(id) || text.startsWith('|' + id))) return <>{text}</>;
  return <>{text.replace(id, () => primary)} <small className="vt-criterion-id">{secondary}</small></>;
}
