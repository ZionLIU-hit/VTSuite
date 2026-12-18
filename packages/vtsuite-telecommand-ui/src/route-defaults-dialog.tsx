import { notifyCommandChange } from '../../vtsuite-library-ui/src/command-notifications.js';
import React, {useState} from 'react';
import { Frame } from './modal-frame.js';
import type { TelecommandController } from './controller.js';
import { acceptsContent, catalogRoute, routeOptions, type PendingRoute } from './pending.js';
import { endpointId, groupKey, groupSelection, updateGroupRules, listGroups, type RouteGroup, type RoutePreferences } from './route-defaults.js';

import { resolveBinding } from './route-pairs.js';
import { RouteSelectors } from './route-selectors.js';

type Assignment = { modelId: string; groups: RouteGroup[]; routes: PendingRoute[];
  preferences: RoutePreferences; interfaceRevision: string; applyPreferences(preferences: RoutePreferences): void };

export function RouteDefaultsDialog({controller, assignment}: {controller: TelecommandController; assignment: Assignment}) {
  const { modelId, groups, preferences, routes, interfaceRevision } = assignment;
  const [chosen, setChosen] = useState(() => new Map<string, string>());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const rows = listGroups(groups, preferences.rules);
  const count = groups.reduce((total,g) => total + g.count, 0);
  const close = () => { if (!busy) controller.patch({modal:null}, modelId); };
  async function save() {
    const rules = updateGroupRules(rows, preferences.rules, chosen);
    setBusy(true); setError('');
    try {
      const result = await controller.library.call('communication.routeDefaults.save', {
        modelId, rules, interfaceRevision, expectedRevision: preferences.revision,
      });
      notifyCommandChange(modelId, 'routes');
      assignment.applyPreferences({revision: String(result.revision), rules});
      controller.patch({modal:null, notice:'接口与封装分配已保存，单条选择及已加入的待发项保持不变。'}, modelId);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <Frame controller={controller} title="分配发送接口与封装" className="vtc-route-defaults" onClose={close}
    footer={<>
      <span>{count} 条 BIN · {rows.length} 组</span>
      <button disabled={busy} onClick={close}>取消</button>
      <button className="vtc-primary" disabled={busy || !rows.length} onClick={() => void save()}>保存分配</button>
    </>}>
    <div className="vtc-route-rules">
      <b>指令来源</b><b>数量</b><b>发送接口 / 封装</b>
      {rows.map(g => {
        const key = groupKey(g);
        const previous = groupSelection(g, groups, preferences.rules);
        const id = chosen.get(key) ?? previous.id;
        const mixed = !chosen.has(key) && previous.mixed;
        const name = g.node || (g.hasControl ? '指令指定主控参数' : g.payloadSemantics === 'full_datagram' ? '完整报文' : '源包');
        const options = routeOptions(routes).filter(r => r.enabled &&
          acceptsContent(r, g.payloadSemantics, g.node || undefined, g.hasControl));
        const auto = g.hasControl ? undefined : catalogRoute(options, undefined, g.node);
        return <React.Fragment key={key}>
          <strong>{name}</strong><span>{g.count}</span>
          <RouteSelectors options={options} active={id ? resolveBinding(options, id) : mixed ? undefined : auto}
            label={name} disabled={busy} semantics={g.payloadSemantics} recommendedNode={g.node}
            placeholder={mixed ? '保留不同的旧分配' : id ? '原设置不可用' : undefined}
            onReset={id || mixed ? () => setChosen(new Map(chosen).set(key, '')) : undefined}
            onChange={r => setChosen(new Map(chosen).set(key, endpointId(r)))}/>
        </React.Fragment>;
      })}
    </div>
    {error && <p className="vtc-form-error" role="alert">{error}</p>}
  </Frame>;
}
