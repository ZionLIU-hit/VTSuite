import { profileLabel } from '../../vtsuite-library-ui/src/control-labels.js';
import type { PendingRoute } from './pending.js';

// The runtime's legacy *binding* identifier is also used by frozen requests.
export const bindingId = (r: PendingRoute) => r.interfaceId ?? '';

// Keep the two selector identities separate. A legacy binding with no explicit
// profile is only compatible with itself, never infer equivalence from its name.
export type RoutePair = { endpoint: string; envelope: string };
export function pairOf(route?: PendingRoute): RoutePair {
  if (!route) return { endpoint: '', envelope: '' };
  return { endpoint: route.endpointId || bindingId(route), envelope: route.envelopeId || bindingId(route) };
}

// Only an explicitly migrated legacy endpoint can satisfy a stored alias.
// Missing or ambiguous aliases never fall back to an arbitrary destination.
export function resolveBinding(routes: PendingRoute[], id?: string) {
  if (!id) return;
  const matches = routes.filter(r => r.interfaceId && (r.interfaceId === id || r.legacyTarget === id));
  return matches.length === 1 ? matches[0] : undefined;
}

export function endpointLabel(r: PendingRoute) {
  return r.pickerEndpointName || r.endpointName || r.interfaceName || r.host + ':' + r.port;
}

export function envelopeLabel(r: PendingRoute, semantics?: string) {
  if (semantics === 'full_datagram') return r.envelopeName && r.envelopeName !== '完整报文直发'
    ? '完整报文直发 · ' + r.envelopeName : '完整报文直发';
  if (r.envelopeName) return profileLabel(r.envelopeName, r);
  if (r.completeDatagramOnly) return '仅限完整报文';
  if (!r.wrapStandard) return '直发（无封装）';
  if (r.standardEnvelope === 'sunwise_control') return profileLabel('', r);
  if (r.standardEnvelope === 'zlq_eb90') return '闭环文件注入（补 00 11 04）';
  return r.standardEnvelope === 'dms_eb90' ? 'DMS 注入' : '标准封装';
}

export function availableBindings(routes: PendingRoute[]) {
  return routes.filter(r => !!r.interfaceId && !r.deleted && r.enabled && !!r.revision);
}

// A legacy alias may have its own ID for a pair that already exists at the
// same address. Keep an active alias and otherwise prefer the original pair.
export function pickerBindings(routes: PendingRoute[], active?: PendingRoute) {
  if (!routes.some(r => r.pickerEndpointId)) return routes;
  const primary = new Map<string, PendingRoute>();
  for (const r of routes) {
    const key = JSON.stringify([r.pickerEndpointId ?? r.endpointId, r.envelopeId]);
    const prior = primary.get(key);
    if (!prior || r.interfaceId === active?.interfaceId ||
        (prior.interfaceId !== active?.interfaceId && !r.pickerEndpointId)) primary.set(key, r);
  }
  return [...primary.values()].map(r => r.pickerEndpointId ? { ...r, endpointId:r.pickerEndpointId } : r);
}

export function routeChoices(routes: PendingRoute[], dimension: keyof RoutePair) {
  const unique = new Map<string, PendingRoute>();
  for (const r of routes) {
    const key = pairOf(r)[dimension];
    if (!unique.has(key)) unique.set(key, r);
  }
  return [...unique];
}

export function resolvePair(routes: PendingRoute[], pair: RoutePair) {
  if (!pair.endpoint || !pair.envelope) return;
  let result: PendingRoute | undefined;
  for (const route of routes) {
    const candidate = pairOf(route);
    if (candidate.endpoint !== pair.endpoint || candidate.envelope !== pair.envelope) continue;
    if (result) return; // Ambiguous configuration. Require a refresh instead of choosing by row order.
    result = route;
  }
  return result;
}

// A partial bulk operation is a map of previously resolved route IDs. Filtering
// by UUID alone, or falling back to an endpoint default, could rewrite the
// dimension the operator explicitly asked to preserve.
export function batchAssignment(routes: PendingRoute[], pair: RoutePair) {
  const { endpoint, envelope } = pair;
  if (!endpoint && !envelope) return;
  const bindings = availableBindings(routes);
  const available = pickerBindings(bindings);
  if (endpoint && envelope) {
    const match = resolvePair(available, pair);
    if (!match) return;
    return { defaultInterfaceId: bindingId(match) };
  }
  const dimension = endpoint ? 'endpoint' : 'envelope';
  const candidates = available.filter(r => pairOf(r)[dimension] === pair[dimension]);
  const routeMap: { from: string; to: string }[] = [];
  // Include old IDs as sources, even when the picker hides a redundant alias.
  for (const before of bindings) {
    const old = pairOf(before);
    const previousEndpoint = before.pickerEndpointId ?? old.endpoint;
    const next = resolvePair(candidates, { endpoint: endpoint || previousEndpoint, envelope: envelope || old.envelope });
    const unchanged = endpoint ? endpoint === previousEndpoint : envelope === old.envelope;
    if (next) routeMap.push({ from: bindingId(before), to: bindingId(unchanged ? before : next) });
  }
  return routeMap.length ? { routeMap } : undefined;
}
