import { resolveBinding } from './route-pairs.js';
import { acceptsContent, isFileInjection, catalogRoute, routeKey, routeOptions, type PendingItem, type PendingRoute } from './pending.js';

type Source = {
  targetType: PendingRoute['targetType'];
  payloadSemantics: PendingItem['semantics'];
  node: string; hasControl?: boolean;
};
export type RouteRule = Source & { interfaceId: string };
export type RouteGroup = Source & { count: number };
export type RoutePreferences = { revision: string; rules: RouteRule[] };
export { bindingId as endpointId } from './route-pairs.js';
export const groupKey = (g: Source) => JSON.stringify([g.payloadSemantics, g.node, ...(g.hasControl ? [true] : [])]);
export function groupRule(g: Source, id: string): RouteRule {
  return { targetType: g.targetType, payloadSemantics: g.payloadSemantics, node: g.node, ...(g.hasControl && { hasControl: true }), interfaceId: id };
}

// Match the source description, independent of the filename, command ID, list page and display language.
export function binRoute(options: PendingRoute[], rules: RouteRule[], meta: Record<string, any>, choice?: string) {
  const node = meta.vtcNode || '';
  const hasControl = !node && !!meta.vtcControl;
  const targetType = meta.targetType || 'standard';
  const payloadSemantics = meta.payloadSemantics || 'command_payload';
  const rule = meta.defaultInterfaceId
    ? groupRule({ targetType, payloadSemantics, node, hasControl }, meta.defaultInterfaceId)
    : rules.find(r => r.targetType === targetType && r.payloadSemantics === payloadSemantics && r.node === node && !!r.hasControl === hasControl);
  // Manual override > protocol preference > group > automatic. Never fall back
  // to another destination when the explicitly assigned route is unavailable.
  if (!choice && rule) {
    const assigned = resolveBinding(options, rule.interfaceId);
    const route = assigned?.enabled && assigned.revision && acceptsContent(assigned, payloadSemantics, node || undefined, hasControl)
      ? assigned : undefined;
    return { route, rule };
  }
  return { route: catalogRoute(options, choice, node), rule };
}

export function applyInitialRoute(row: PendingItem, routes: PendingRoute[], rules: RouteRule[], choice?: string): PendingItem {
  if (row.needsInterface || row.result || row.requestId || row.interfaceRevision || row.interfaceId || row.selectedRouteKey) return row;
  const bin = row.source.kind === 'bin';
  if (!bin && !row.controlNode && !row.defaultInterfaceId) return row;
  const { route, rule } = binRoute(routeOptions(routes), rules,
    { targetType: row.target, payloadSemantics: row.semantics, vtcNode: row.controlNode, vtcControl: row.controlSignature, defaultInterfaceId: row.defaultInterfaceId }, choice);
  if (!rule && !choice && !row.controlNode) return row;
  if (!route?.enabled || !route.revision || !acceptsContent(route, row.semantics, row.controlNode, !!row.controlSignature))
    return { ...row, needsInterface: true };
  return { ...row, interfaceId: route.interfaceId, interfaceName: route.interfaceName,
    interfaceRevision: route.revision, selectedRouteKey: routeKey(route) };
}

export function listGroups(groups: RouteGroup[], rules: RouteRule[]): RouteGroup[] {
  const all = new Map<string, RouteGroup>();
  for (const g of groups) {
    const key = groupKey(g);
    all.set(key, { ...g, count: g.count + (all.get(key)?.count ?? 0) });
  }
  for (const rule of rules) if (!all.has(groupKey(rule))) all.set(groupKey(rule), { ...rule, count: 0 });
  return [...all.values()].sort((a,b) => b.count - a.count || groupKey(a).localeCompare(groupKey(b)));
}

// Expose one choice per content group. The stored format still distinguishes
// legacy source types, so leave untouched groups (including conflicts) intact.
export function groupSelection(group: RouteGroup, groups: RouteGroup[], rules: RouteRule[]) {
  const key = groupKey(group);
  const existing = rules.filter(r => groupKey(r) === key);
  const ids = new Set(existing.map(r => r.interfaceId));
  const mixed = ids.size > 1 || (ids.size === 1 && groups.some(g =>
    groupKey(g) === key && !existing.some(r => r.targetType === g.targetType)));
  return { mixed, id: mixed ? '' : existing[0]?.interfaceId ?? '' };
}

export function updateGroupRules(groups: RouteGroup[], rules: RouteRule[], changed: ReadonlyMap<string, string>) {
  const result = rules.filter(r => !changed.has(groupKey(r)));
  for (const group of groups) {
    const id = changed.get(groupKey(group));
    if (!id) continue;
    for (const targetType of ['standard', 'dynamics'] as const)
      result.push(groupRule({ ...group, targetType }, id));
  }
  return result;
}

export function batchRoutes(routes: PendingRoute[], injection: boolean) {
  return routeOptions(routes).filter(r => r.enabled && !!r.revision && acceptsContent(r, 'command_payload') &&
    (!injection || isFileInjection(r)));
}
