import { resolveBinding } from './route-pairs.js';
import { RouteSelectors } from './route-selectors.js';
import React, { useContext } from 'react';
import { endpointId, type RoutePreferences } from './route-defaults.js';
import { acceptsContent, routeLabel, routeOptions, type PendingRoute } from './pending.js';

type Routes = {routes: PendingRoute[]; interfaceRevision?: string; loadError: string;
  preferences?: RoutePreferences; choose?(resourceId: string, value: string): void};
export const ProtocolRoutes = React.createContext<Routes>({routes:[], loadError:''});

type Props = { hasControl?: boolean; metadata?: Record<string,any>; disabled?: boolean; onChange?(id:string):void };

// Only persist the model-local identifier. Names, addresses and revisions must
// come from the current model, never from an imported protocol or its label.
export function ProtocolInterface({metadata, disabled, onChange, hasControl = false}:Props) {
  const {routes, interfaceRevision, loadError} = useContext(ProtocolRoutes);
  const id=metadata?.default_interface_id || '';
  const node=metadata?.sunwise_control?.node;
  const available=routeOptions(routes).filter(route=>
    route.enabled && route.revision && acceptsContent(route,'command_payload',node,hasControl || !!metadata?.sunwise_control));
  const selected=resolveBinding(available,id);
  const loading=!interfaceRevision && !routes.length && !loadError;
  const label=selected ? routeLabel(selected,'command_payload')
    : loading ? '读取接口中…' : loadError ? '接口读取失败' : '默认接口不可用，需重选';
  const hint=selected ? label+' · '+selected.host+':'+selected.port : loadError || String(id);
  if (!onChange) return id ? <span title={hint} className={selected || loading ? undefined : 'vtc-native-sendability-error'}>{label}</span> : null;
  return <RouteSelectors mode="fields" active={selected} options={available} disabled={disabled || loading}
    recommendedNode={node} placeholder={id || loading || loadError ? label : !available.length ? '暂无兼容接口' : '按发送管理分配'}
    resetLabel="按发送管理分配" onReset={id ? () => onChange('') : undefined}
    onChange={r => onChange(endpointId(r))}/>;
}
