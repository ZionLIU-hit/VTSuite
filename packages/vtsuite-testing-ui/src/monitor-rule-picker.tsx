import React, { useMemo, useState } from 'react';
import { Dialog } from './components.js';
import { ACTION_LABELS, REQ_LABELS, summarizeCriteriaGroup } from './companion-monitoring.js';
import { asJson, newId, type Json } from './model.js';

export type PickedMonitorRule = {
  rule: Json;
  sourceProfileId: string;
  sourceProfileName: string;
  sourceGroupName: string;
};

const rows = (value: unknown) => Array.isArray(value) ? value.map(asJson) : [];

export function ruleCatalog(profiles: Json[]) {
  return profiles.flatMap((profile, pi) => {
    const profileId = String(profile.profile_id || '');
    const profileName = String(profile.name || profileId || '未命名准则');
    const profileKey = profileId || '#' + pi;
    return rows(profile.groups).flatMap((group, gi) => {
      const groupKey = JSON.stringify([profileKey, group.group_id || gi]);
      const groupName = String(group.name || '未分组');
      return rows(group.rules).flatMap(rule => {
        if (typeof rule.rule_id !== 'string' || !rule.rule_id || rule.enabled === false) return [];
        const id = rule.rule_id;
        const name = String(rule.name || id);
        const interval = asJson(rule.judgement_interval);
        const requirement = String(interval.requirement ?? 'HOLD');
        const mode = REQ_LABELS[requirement] ?? requirement;
        const action = String(rule.alarm_action ?? 'ALARM');
        const handling = requirement === 'RECORD_CHANGES' ? '—' : ACTION_LABELS[action] ?? action;
        const summary = summarizeCriteriaGroup(asJson(rule.assertion), requirement === 'RECORD_CHANGES');
        const telemetry = [rule.assertion, interval.start, interval.end].flatMap(group =>
          rows(asJson(group).criteria).flatMap(c => [c.telemetry_id, c.telemetry_name, asJson(c.calculation).telemetry_ids]));
        const search = [profileName, groupName, name, summary, mode, handling, ...telemetry].join(' ').toLowerCase();
        return [{key: JSON.stringify([groupKey, id]), profileKey, profileId, profileName, groupKey, groupName,
          id, name, mode, handling, summary, search, rule}];
      });
    });
  });
}

type Entry = ReturnType<typeof ruleCatalog>[number];

export function pickMonitorRules(entries: Entry[], selected: Set<string>, existingIds: Set<string>): PickedMonitorRule[] {
  const used = new Set(existingIds);
  // Selection spans searches, profiles and groups. Never confirm from the current page alone.
  return entries.filter(item => selected.has(item.key)).map(item => {
    const rule = structuredClone(item.rule);
    const id = used.has(item.id) ? newId('rule') : item.id;
    used.add(id);
    rule.rule_id = id;
    return { rule, sourceProfileId: item.profileId, sourceProfileName: item.profileName, sourceGroupName: item.groupName };
  });
}

function groupBy(entries: Entry[], field: 'profileKey' | 'groupKey') {
  const groups = new Map<string, Entry[]>();
  for (const entry of entries) {
    const key = entry[field];
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(entry);
  }
  return groups;
}

export function MonitorRulePickerDialog({
  profiles, existingIds, loading, feedback, onConfirm, onClose,
}: {
  profiles: Json[];
  existingIds: Set<string>;
  loading?: boolean;
  feedback?: string;
  onConfirm(picked: PickedMonitorRule[]): void;
  onClose(): void;
}) {
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [showSelected, setShowSelected] = useState(false);
  const catalog = useMemo(() => ruleCatalog(profiles), [profiles]);
  const search = query.trim().toLowerCase();
  const matches = useMemo(() => groupBy(catalog.filter(item => item.search.includes(search)), 'profileKey'), [catalog, search]);
  const profile = matches.get(scope) ?? matches.values().next().value ?? [];
  const groups = useMemo(() => groupBy(catalog, 'groupKey'), [catalog]);
  const picked = catalog.filter(item => selected.has(item.key));
  const reviewing = showSelected && !!picked.length;
  const visible = reviewing ? picked : profile;
  const sections = groupBy(visible, 'groupKey');
  const checked = visible.filter(item => selected.has(item.key)).length;
  const mark = (items: Entry[], add: boolean) => {
    const next = new Set(selected);
    items.forEach(item => add ? next.add(item.key) : next.delete(item.key));
    if (!next.size) setShowSelected(false);
    setSelected(next);
  };
  const navigate = (key: string) => {
    setScope(key);
    setShowSelected(false);
  };
  return <Dialog title="引用判读规则" wide close={onClose} actions={<>
    <span className="vt-rule-picker-count" aria-live="polite">已选 {picked.length} 条规则</span>
    <button type="button" onClick={onClose}>取消</button>
    <button type="button" className="vt-test-primary" disabled={!picked.length || loading}
      onClick={() => onConfirm(pickMonitorRules(catalog, selected, existingIds))}>引入所选规则</button>
  </>}>
    <div className="vt-rule-picker">
      <div className="vt-rule-picker-tools">
        <input type="search" placeholder="搜索准则、分组、规则或遥测" aria-label="搜索判读库" value={query} autoFocus
          onChange={e => { setQuery(e.target.value); setShowSelected(false); }}/>
        <button type="button" aria-pressed={reviewing} disabled={!picked.length}
          onClick={() => setShowSelected(!reviewing)}>{reviewing ? '返回列表' : '查看已选'}</button>
      </div>
      {loading && <p className="vt-test-muted">正在读取判读库…</p>}
      {!loading && feedback && <p className="vt-test-muted">{feedback}</p>}
      <div className="vt-rule-picker-body">
        <nav aria-label="判读准则">
          <strong>判读准则</strong>
          {[...matches].map(([key, items]) =>
            <button type="button" key={key} title={items[0].profileName}
              aria-pressed={!reviewing && profile[0]?.profileKey === key} onClick={() => navigate(key)}>
              <span>{items[0].profileName}</span><small>{items.length}</small>
            </button>)}
        </nav>
        <div className="vt-rule-picker-list" key={JSON.stringify([scope, search, reviewing])}>
          <label className="vt-rule-picker-heading">
            <input type="checkbox" aria-label={reviewing ? '全选或取消所有已选规则' : '全选当前列表'}
              ref={el => { if (el) el.indeterminate = checked > 0 && checked < visible.length; }}
              disabled={!visible.length} checked={!!visible.length && checked === visible.length}
              onChange={e => mark(visible, e.target.checked)}/>
            <span>规则名称</span><span>判读内容</span><span>判读模式</span><span>处理</span>
          </label>
          {!visible.length && !loading && <p className="vt-rule-picker-empty">
            {catalog.length ? '没有匹配的判读规则。' : '当前型号的判读库中没有已启用的规则。'}
          </p>}
          {[...sections].map(([key, items]) => {
            const first = items[0];
            const source = reviewing ? first.profileName + ' / ' + first.groupName : first.groupName;
            // The table header affects visible rows. A group checkbox always means the full
            // enabled group, even when only a subset matches the query.
            const targets = reviewing ? items : groups.get(key)!;
            const count = targets.filter(item => selected.has(item.key)).length;
            const action = reviewing ? '取消本组已选' : '整组选择';
            return <section key={key} aria-label={source}>
              <label className="vt-rule-picker-group">
                <input type="checkbox" aria-label={action + ' ' + source + ' ' + targets.length + ' 条'}
                  checked={count === targets.length}
                  ref={el => { if (el) el.indeterminate = count > 0 && count < targets.length; }}
                  onChange={e => mark(targets, e.target.checked)}/>
                <span title={source}>{source}</span>
                <small>{items.length < targets.length && '匹配 ' + items.length + ' 条 · '}
                  {reviewing ? '已选 ' : '整组 '}{targets.length} 条</small>
              </label>
              {items.map(item =>
                <label key={item.key} className="vt-rule-picker-row" data-selected={selected.has(item.key)}>
                  <input type="checkbox" checked={selected.has(item.key)} onChange={e => mark([item], e.target.checked)}/>
                  <span className="vt-rule-picker-name"><span title={item.name}>{item.name}</span>
                    {existingIds.has(item.id) && <small title="再次引用将创建副本">已引用</small>}
                  </span>
                  <span title={item.summary}>{item.summary}</span>
                  <span>{item.mode}</span><span>{item.handling}</span>
                </label>)}
            </section>;
          })}
        </div>
      </div>
    </div>
  </Dialog>;
}
