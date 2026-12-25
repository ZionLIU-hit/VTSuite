import { createContext, useContext } from 'react';
import { definitionReferences, refKey } from '../../vtsuite-telemetry-ui/src/controller.js';
import { telemetryOptionDetails, telemetryOptionId, telemetryOptionText } from '../../vtsuite-library-ui/src/telemetry-options.js';
import { asJson, telemetryAtom, telemetryIdentity, type Json, type TelemetryIdentity } from './model.js';

export const ResourceFocus = createContext<string>('');
export const useResourceFocus = () => useContext(ResourceFocus);

export const telemetryDragType = 'application/x-vtsuite-test-telemetry';
export type ShelfItem = { original: Json; definition: Json; key: string; id: string; name: string; detail: string; search: string };
const catalogs = new WeakMap<Json[], ShelfItem[]>();

// Resolve every binding of a shared field, including separate packets with
// the same display name. Never guess between duplicate exact references.
export function telemetryCatalog(definitions: Json[]): ShelfItem[] {
  const cached = catalogs.get(definitions);
  if (cached) return cached;
  const entries = new Map<string, ShelfItem | undefined>();
  const sources = new Map<string, number>();
  const packets = new Map<string, number>();
  for (const definition of definitions) {
    const refs: TelemetryIdentity[] = Array.isArray(definition.packetBindings) && definition.packetBindings.length
      || Array.isArray(definition.sourceIds) && definition.sourceIds.length
      ? definitionReferences(definition) : [telemetryIdentity(telemetryAtom(definition))];
    for (const identity of refs) {
      const { sourceId, packetId, telemetryId: id } = identity;
      if (!id.trim()) continue;
      const key = refKey(identity);
      if (entries.has(key)) { entries.set(key, undefined); continue; }
      const name = telemetryOptionText(definition.name) || telemetryOptionText(definition.displayName);
      if (sourceId && !sources.has(sourceId)) sources.set(sourceId, sources.size + 1);
      const source = telemetryOptionText(definition.sourceName) || telemetryOptionText(sourceId) || (sourceId && '来源 ' + sources.get(sourceId));
      if (packetId && !packets.has(packetId)) packets.set(packetId, packets.size + 1);
      const packet = telemetryOptionText(definition.packetName) || telemetryOptionText(packetId) || (packetId && '分包 ' + packets.get(packetId)) || telemetryOptionText(definition.subsystem);
      const detail = [source, packet].filter(Boolean).join(' · ');
      entries.set(key, { original: definition, key, id, name: name === id ? '' : name, detail, definition: { ...definition, identity },
        search: [telemetryOptionId(definition, id), name, ...telemetryOptionDetails(definition), telemetryOptionText(sourceId),
          telemetryOptionText(packetId)].join(' ').toLocaleLowerCase() });
    }
  }
  const catalog = [...entries.values()].filter((item): item is ShelfItem => !!item);
  catalogs.set(definitions, catalog);
  return catalog;
}

export function readTelemetryDrop(data: Pick<DataTransfer, 'getData'>, definitions: Json[], modelId: string): Json | undefined {
  if (!modelId) return;
  try {
    const { modelId: source, key } = asJson(JSON.parse(data.getData(telemetryDragType)));
    if (source !== modelId || typeof key !== 'string') return;
    return telemetryCatalog(definitions).find(item => item.key === key)?.definition;
  } catch { return; }
}

export function expandResourceGroup(group: HTMLElement) {
  for (let node: HTMLElement | null = group; node; node = node.parentElement)
    if (node instanceof HTMLDetailsElement) node.open = true;
  group.querySelector<HTMLButtonElement>(':scope > header > button[data-fold][aria-expanded="false"]')?.click();
}
