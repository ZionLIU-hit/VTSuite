import React, { useContext } from 'react';
import { endpointId, type RoutePreferences } from './route-defaults.js';
import { acceptsContent, routeLabel, routeOptions, type PendingRoute } from './pending.js';

type Routes = {routes: PendingRoute[]; interfaceRevision?: string; loadError: string;
  preferences?: RoutePreferences; choose?(resourceId: string, value: string): void};
export const ProtocolRoutes = React.createContext<Routes>({routes:[], loadError:''});

type Props = { hasControl?: boolean; metadata?: Record<string,any>; target?: string; disabled?: boolean; onChange?(id:string):void };

// Only persist the model-local identifier. Names, addresses and revisions must
// come from the current model, never from an imported protocol or its label.
export function ProtocolInterface({metadata, target='standard', disabled, onChange, hasControl = false}:Props) {
  const {routes, interfaceRevision, loadError} = useContext(ProtocolRoutes);
  const id=metadata?.default_interface_id || '';
  const node=metadata?.sunwise_control?.node;
  const available=routeOptions(routes,target).filter(route=>
    route.revision && acceptsContent(route,'command_payload',node,hasControl));
  const selected=available.find(route=>endpointId(route)===id && route.enabled);
  const loading=!interfaceRevision && !routes.length && !loadError;
  const label=selected ? routeLabel(selected,'command_payload')
    : loading ? '读取接口中…' : loadError ? '接口读取失败' : '默认接口不可用，需重选';
  const hint=selected ? label+' · '+selected.host+':'+selected.port : loadError || String(id);
  if (!onChange) return id ? <span title={hint} className={selected || loading ? undefined : 'vtc-native-sendability-error'}>{label}</span> : null;
  return <label>默认接口<select aria-label="默认发送接口" title={id ? hint : loadError || '沿用发送管理的分配规则'}
      disabled={disabled || loading} value={id} onChange={e=>onChange(e.target.value)}>
    <option value="">按发送管理分配</option>
    {id && !selected && <option value={id} disabled>{label}</option>}
    {available.filter(r=>r.enabled || endpointId(r)!==id).map(r=>
      <option key={endpointId(r)} value={endpointId(r)} disabled={!r.enabled}
        title={r.host+':'+r.port}>{routeLabel(r,'command_payload')} · {r.port}</option>)}
  </select></label>;
}
