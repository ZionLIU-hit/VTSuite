import { acceptsContent, catalogRoute, routeKey, routeOptions, type PendingItem, type PendingRoute } from './pending.js';

type Source = {
  targetType: PendingRoute['targetType'];
  payloadSemantics: PendingItem['semantics'];
  node: string; hasControl?: boolean;
};
export type RouteRule = Source & { interfaceId: string };
export type RouteGroup = Source & { count: number };
export type RoutePreferences = { revision: string; rules: RouteRule[] };
export const endpointId = (r: PendingRoute) => r.interfaceId || r.targetType;
export const groupKey = (g: Source) => JSON.stringify([g.targetType, g.payloadSemantics, g.node, ...(g.hasControl ? [true] : [])]);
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
  const assigned = !choice && rule;
  const route = assigned ? options.find(r => endpointId(r) === assigned.interfaceId &&
    r.enabled && r.revision && r.targetType === targetType && acceptsContent(r, payloadSemantics, node || undefined, hasControl))
    : hasControl && !choice ? undefined : catalogRoute(options, choice, node);
  return { route, rule };
}

export function applyInitialRoute(row: PendingItem, routes: PendingRoute[], rules: RouteRule[], choice?: string): PendingItem {
  if (row.needsInterface || row.result || row.requestId || row.interfaceRevision || row.interfaceId || row.sceneFrame || row.selectedRouteKey) return row;
  const bin = row.source.kind === 'bin';
  if (!bin && !row.controlNode && !row.defaultInterfaceId) return row;
  const { route, rule } = binRoute(routeOptions(routes, row.target), rules,
    { targetType: row.target, payloadSemantics: row.semantics, vtcNode: row.controlNode, vtcControl: row.controlSignature, defaultInterfaceId: row.defaultInterfaceId }, choice);
  if (!rule && !choice && !row.controlNode) return row;
  if (!route?.enabled || !route.revision || !acceptsContent(route, row.semantics, row.controlNode, !!row.controlSignature))
    return { ...row, needsInterface: true };
  return { ...row, interfaceId: route.interfaceId, interfaceName: route.interfaceName,
    interfaceRevision: route.revision, selectedRouteKey: routeKey(route) };
}

export function listGroups(groups: RouteGroup[], rules: RouteRule[]): RouteGroup[] {
  const all = new Map(groups.map(g => [groupKey(g), g]));
  for (const rule of rules) if (!all.has(groupKey(rule))) all.set(groupKey(rule), { ...rule, count: 0 });
  return [...all.values()].sort((a,b) => b.count - a.count || groupKey(a).localeCompare(groupKey(b)));
}

export function batchRoutes(routes: PendingRoute[], injection: boolean) {
  return routes.filter(r => r.enabled && !!r.revision && acceptsContent(r, 'command_payload') &&
    (!injection || (r.targetType === 'standard' && r.wrapStandard && r.standardEnvelope === 'zlq_eb90')));
}
