import React, {useState} from 'react';
import { Frame } from './modal-frame.js';
import type { TelecommandController } from './controller.js';
import { acceptsContent, catalogRoute, routeLabel, routeOptions, type PendingRoute } from './pending.js';
import { endpointId, groupKey, groupRule, listGroups, type RouteGroup, type RoutePreferences } from './route-defaults.js';

type Assignment = { modelId: string; groups: RouteGroup[]; routes: PendingRoute[];
  preferences: RoutePreferences; interfaceRevision: string; applyPreferences(preferences: RoutePreferences): void };

export function RouteDefaultsDialog({controller, assignment}: {controller: TelecommandController; assignment: Assignment}) {
  const { modelId, groups, preferences, routes, interfaceRevision } = assignment;
  const [chosen, setChosen] = useState(() => new Map(preferences.rules.map(r => [groupKey(r), r.interfaceId])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const rows = listGroups(groups, preferences.rules);
  const count = groups.reduce((total,g) => total + g.count, 0);
  const close = () => { if (!busy) controller.patch({modal:null}, modelId); };
  async function save() {
    const rules = rows.flatMap(g => {
      const id = chosen.get(groupKey(g));
      return id ? [groupRule(g, id)] : [];
    });
    setBusy(true); setError('');
    try {
      const result = await controller.library.call('communication.routeDefaults.save', {
        modelId, rules, interfaceRevision, expectedRevision: preferences.revision,
      });
      assignment.applyPreferences({revision: String(result.revision), rules});
      controller.patch({modal:null, notice:'接口分配已保存，单条选择及已加入的待发项保持不变。'}, modelId);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <Frame controller={controller} title="分配发送接口" className="vtc-route-defaults" onClose={close}
    footer={<>
      <span>{count} 条 BIN · {groups.length} 组</span>
      <button disabled={busy} onClick={close}>取消</button>
      <button className="vtc-primary" disabled={busy || !rows.length} onClick={() => void save()}>保存分配</button>
    </>}>
    <div className="vtc-route-rules">
      <b>指令来源</b><b>数量</b><b>默认接口</b>
      {rows.map(g => {
        const key = groupKey(g), id = chosen.get(key) || '';
        const name = g.node || (g.targetType === 'standard' ? '标准' : '动力学') +
          (g.hasControl ? ' · 指令指定主控参数' : g.payloadSemantics === 'full_datagram' ? ' · 完整报文' : ' · 源包');
        const options = routeOptions(routes, g.targetType).filter(r => r.enabled &&
          acceptsContent(r, g.payloadSemantics, g.node || undefined, g.hasControl));
        const auto = g.hasControl ? undefined : catalogRoute(options, undefined, g.node);
        return <React.Fragment key={key}>
          <strong>{name}</strong><span>{g.count}</span>
          <select aria-label={name + ' 默认接口'} value={id} disabled={busy}
            onChange={e => setChosen(new Map(chosen).set(key,e.target.value))}>
            <option value="">{auto ? '自动 · ' + routeLabel(auto, g.payloadSemantics) : '自动 · 待选择'}</option>
            {id && !options.some(r => endpointId(r) === id) && <option disabled value={id}>原接口不可用</option>}
            {options.map(r => <option key={endpointId(r)} value={endpointId(r)}>
              {routeLabel(r, g.payloadSemantics)} · {r.host}:{r.port}
            </option>)}
          </select>
        </React.Fragment>;
      })}
    </div>
    {error && <p className="vtc-form-error" role="alert">{error}</p>}
  </Frame>;
}
