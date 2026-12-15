import { acceptsContent, catalogRoute, routeKey, routeOptions, type PendingItem, type PendingRoute } from './pending.js';

type Source = {
  targetType: PendingRoute['targetType'];
  payloadSemantics: PendingItem['semantics'];
  node: string;
};
export type RouteRule = Source & { interfaceId: string };
export type RouteGroup = Source & { count: number };
export type RoutePreferences = { revision: string; rules: RouteRule[] };
export const endpointId = (r: PendingRoute) => r.interfaceId || r.targetType;
export const groupKey = (g: Source) => JSON.stringify([g.targetType, g.payloadSemantics, g.node]);
export function groupRule(g: Source, id: string): RouteRule {
  return { targetType: g.targetType, payloadSemantics: g.payloadSemantics, node: g.node, interfaceId: id };
}

// Match the source description, independent of the filename, command ID, list page and display language.
export function binRoute(options: PendingRoute[], rules: RouteRule[], meta: Record<string, any>, choice?: string) {
  const node = meta.vtcNode || '';
  const rule = rules.find(r => r.targetType === (meta.targetType || 'standard') &&
    r.payloadSemantics === (meta.payloadSemantics || 'command_payload') && r.node === node);
  // An explicit assignment that was removed or disabled must never fall back to another destination.
  const route = !choice && rule ? options.find(r => endpointId(r) === rule.interfaceId) : catalogRoute(options, choice, node);
  return { route, rule };
}

export function applyInitialRoute(row: PendingItem, routes: PendingRoute[], rules: RouteRule[], choice?: string): PendingItem {
  if (row.needsInterface || row.result || row.requestId || row.interfaceRevision || row.interfaceId || row.sceneFrame || row.selectedRouteKey) return row;
  const bin = row.source.kind === 'bin';
  if (!bin && !row.controlNode) return row;
  const { route, rule } = binRoute(routeOptions(routes, row.target), rules,
    { targetType: row.target, payloadSemantics: row.semantics, vtcNode: row.controlNode }, choice);
  if (!rule && !choice && !row.controlNode) return row;
  if (!route?.enabled || !route.revision || !acceptsContent(route, row.semantics, row.controlNode, bin))
    return { ...row, needsInterface: true };
  return { ...row, interfaceId: route.interfaceId, interfaceName: route.interfaceName,
    interfaceRevision: route.revision, selectedRouteKey: routeKey(route) };
}

export function listGroups(groups: RouteGroup[], rules: RouteRule[]): RouteGroup[] {
  const all = new Map(groups.map(g => [groupKey(g), g]));
  for (const rule of rules) if (!all.has(groupKey(rule))) all.set(groupKey(rule), { ...rule, count: 0 });
  return [...all.values()].sort((a,b) => b.count - a.count || groupKey(a).localeCompare(groupKey(b)));
}
