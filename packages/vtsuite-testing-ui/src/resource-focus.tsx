import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { definitionReferences, refKey } from '../../vtsuite-telemetry-ui/src/controller.js';
import { asJson, telemetryAtom, telemetryIdentity, type Json, type TelemetryIdentity } from './model.js';

type Insert = (definitions: Json[]) => void;
type Kind = 'command' | 'telemetry';
interface Focus {
  modelId: string;
  activeKey?: string;
  activate(key: string, kind: Kind): void;
  register(key: string, insert: Insert): () => void;
}

export const ResourceFocus = createContext<Focus | null>(null);
export const useResourceFocus = () => useContext(ResourceFocus);

export function useResourceLibrary(modelId: string, scope: string) {
  const receivers = useRef(new Map<string, Insert>());
  const [target, setTarget] = useState<{ scope: string; key: string; kind: Kind; ready: boolean }>();
  const activate = useCallback((key: string, kind: Kind) => {
    setTarget(old => old?.key === key && old.scope === scope && old.kind === kind ? old
      : { key, kind, scope, ready: receivers.current.has(key) });
  }, [scope]);
  const register = useCallback((key: string, insert: Insert) => {
    const map = receivers.current;
    map.set(key, insert);
    // An editor can replace its callback on each keystroke. Only publish a
    // readiness change when the registration has actually appeared or gone.
    const sync = () => setTarget(old => old?.key === key && old.ready !== map.has(key)
      ? { ...old, ready: map.has(key) } : old);
    sync();
    return () => {
      if (map.get(key) === insert) map.delete(key);
      queueMicrotask(sync);
    };
  }, []);
  const current = target?.scope === scope ? target : undefined;
  const activeKey = current?.key;
  const focus = useMemo(() => ({ modelId, activeKey, activate, register }), [modelId, activeKey, activate, register]);
  const chooseLibrary = (kind: Kind) => activate(activeKey || 'command', kind);
  return { focus, telemetry: current?.kind === 'telemetry', ready: !!current?.ready, receivers, chooseLibrary };
}

export const telemetryDragType = 'application/x-vtsuite-test-telemetry';
type ShelfItem = { definition: Json; key: string; id: string; name: string; detail: string; search: string };
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const catalogs = new WeakMap<Json[], ShelfItem[]>();
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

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
      const name = text(definition.name) || text(definition.displayName);
      if (sourceId && !sources.has(sourceId)) sources.set(sourceId, sources.size + 1);
      const source = text(definition.sourceName) || (uuid.test(sourceId) ? '来源 ' + sources.get(sourceId) : sourceId);
      if (packetId && !packets.has(packetId)) packets.set(packetId, packets.size + 1);
      const packet = text(definition.packetName) || (uuid.test(packetId) ? '分包 ' + packets.get(packetId) : packetId) || text(definition.subsystem);
      const detail = [source, packet].filter(Boolean).join(' · ');
      entries.set(key, { key, id, name: name === id ? '' : name, detail, definition: { ...definition, identity },
        search: [id, name, detail, text(definition.subsystem)].join(' ').toLocaleLowerCase() });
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
