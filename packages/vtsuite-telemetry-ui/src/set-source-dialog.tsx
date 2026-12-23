import React, { useMemo, useState } from 'react';
import type { Definition, TelemetryController, TmState } from './controller.js';
import { createSearchMatcher } from './telemetry-search.js';
import { useSearchHighlight } from '../../vtsuite-library-ui/src/search-highlight.js';

interface DialogProps {
  controller: TelemetryController;
  state: Pick<TmState, 'busy'>;
  modal: NonNullable<TmState['modal']>;
}

interface SourcesProps extends DialogProps {
  packetSources: Definition[];
  close(): void;
  removeProtocolSetSource(id: string): Promise<void>;
}

function sourceLabel(source: Definition): string {
  return source.groupName || source.protocol?.protocolName || source.originalFilename || source.sourceId;
}

export function SetSourceDialog({ controller, state, modal, packetSources, close, removeProtocolSetSource }: SourcesProps) {
  const { resourceId, version } = modal;
  const setName = modal.protocol?.protocolSetName || modal.name;
  const [query, setQuery] = useState('');
  const matches = createSearchMatcher(query);
  const highlight = useSearchHighlight(query);
  const filtered = packetSources.filter(source => matches([sourceLabel(source), source.originalFilename]));
  const busy = Boolean(state.busy);
  return <div className="vtm-set-content">
    <div className="vtm-set-heading">
      <div><span className="vtm-set-caption">目标协议集</span><strong>{setName || resourceId}</strong></div>
      <button type="button" className="vtm-confirm-action" disabled={busy}
        onClick={() => controller.patch({ modal: { kind: 'add-set-source', resourceId, name: setName } })}>添加协议来源…</button>
    </div>
    {packetSources.length ? <>
      <div className="vtm-set-tools">
        <strong>协议来源 <span>{query ? filtered.length + ' / ' : ''}{packetSources.length}</span></strong>
        {packetSources.length > 5 && <input type="search" aria-label="搜索协议来源" placeholder="搜索来源或文件名" value={query}
          onChange={event => setQuery(event.target.value)}/>}
      </div>
      <ul className="vtm-set-rows">
        {filtered.map(source => {
          const label = sourceLabel(source);
          const id = String(source.sourceId);
          const current = { resourceId, version, protocolSourceId: id, name: source.groupName, setName };
          const count = source.telemetryCount ?? source.protocol?.telemetry?.length;
          return <li key={id}>
            <div className="vtm-set-source-name">
              <strong title={label}>{highlight(label)}</strong>
              {source.originalFilename && source.originalFilename !== label &&
                <span title={source.originalFilename}>{highlight(source.originalFilename)}</span>}
            </div>
            <span className="vtm-set-count">{count != null ? count + ' 项' : '—'}</span>
            <div className="vtm-set-actions" role="group" aria-label={label}>
              <button type="button" disabled={busy} onClick={() => {
                close(); void controller.editRegisteredProtocol(String(resourceId), id);
              }}>编辑</button>
              <button type="button" disabled={busy} className="vtm-set-replace" onClick={() => controller.patch({ modal: {
                ...current, kind: 'replace-set-source', sourceName: label, originalFilename: source.originalFilename, telemetryCount: count,
              } })}>替换来源…</button>
              <button type="button" disabled={busy} onClick={() => controller.patch({ modal: {
                ...current, kind: 'rename-set-source',
              } })}>重命名…</button>
              <button type="button" disabled={busy} onClick={() => void controller.openExport(resourceId, id)}>导出…</button>
              <button type="button" disabled={busy} className="vtm-set-remove" onClick={() => {
                if (window.confirm('从协议集中移除「' + label + '」？原文件不会删除。')) void removeProtocolSetSource(id);
              }}>移除</button>
            </div>
          </li>;
        })}
        {!filtered.length && <li className="vtm-set-empty">没有匹配的协议来源</li>}
      </ul>
    </> : <div className="vtm-set-empty">协议集尚无来源，请添加一份普通遥测协议。</div>}
  </div>;
}

interface ReplaceProps extends DialogProps {
  ordinaryProtocols: Definition[];
  path: string;
  setPath(value: string): void;
  protocolSourceId: string;
  sourceFileToken: string;
  setSourceFileToken(value: string): void;
  selectedSourceName: string;
  setSelectedSourceName(value: string): void;
  sourceReplacement?: Definition;
  setSourceReplacement(value?: Definition): void;
  setAcknowledgeSourceImpact(value: boolean): void;
  pickAddSetSource(): Promise<void>;
}

function protocolName(resource: Definition): string {
  return resource.telemetryName || resource.displayName || resource.name || resource.file?.name || resource.resourceId;
}

export function ReplaceSetSourceDialog(props: ReplaceProps) {
  const { controller, modal, state, ordinaryProtocols, protocolSourceId, path, sourceFileToken,
    selectedSourceName, sourceReplacement, setSourceReplacement, setAcknowledgeSourceImpact } = props;
  const busy = Boolean(state.busy);
  const selected = ordinaryProtocols.find(item => item.resourceId === path);
  const selectedFile = selected?.file?.path || selected?.path || selected?.file?.name;
  const current = modal.sourceName || protocolSourceId;
  const preview = () => controller.run('比较协议来源', async () => {
    setSourceReplacement(undefined);
    setAcknowledgeSourceImpact(false);
    const result = await controller.previewSourceReplacement(
      String(modal.resourceId), protocolSourceId, path || undefined, sourceFileToken || undefined);
    setSourceReplacement(result);
  });
  return <div className="vtm-set-content">
    <div className="vtm-set-context">
      <span className="vtm-set-caption">目标协议集</span><strong>{modal.setName || modal.resourceId}</strong>
      <span className="vtm-set-caption">当前来源</span>
      <div>
        <strong>{current}</strong>
        {modal.telemetryCount != null && <span className="vtm-set-count">{modal.telemetryCount} 项</span>}
        {modal.originalFilename && modal.originalFilename !== current && <div className="vtm-set-file">{modal.originalFilename}</div>}
      </div>
    </div>
    <div className="vtm-set-choice">
      <strong>新来源</strong>
      <select aria-label="选择普通遥测协议" value={path} disabled={busy}
        title={selectedSourceName || selectedFile || (selected && protocolName(selected))}
        onChange={event => {
          props.setPath(event.target.value);
          props.setSourceFileToken('');
          props.setSelectedSourceName('');
          setSourceReplacement(undefined);
          setAcknowledgeSourceImpact(false);
        }}>
        <option value="">{sourceFileToken ? '本地文件 · ' + selectedSourceName :
          ordinaryProtocols.length ? '从型号库选择普通遥测协议' : '暂无可用协议，请浏览本地文件'}</option>
        {ordinaryProtocols.map(item => {
          const file = item.file?.path || item.path || item.file?.name;
          const name = protocolName(item);
          return <option key={item.resourceId} value={item.resourceId} title={file}>
            {name}{file && name !== file ? ' · ' + file : ''}
          </option>;
        })}
      </select>
      <button type="button" disabled={busy} onClick={() => void props.pickAddSetSource()}>浏览…</button>
      <button type="button" disabled={busy || (!path && !sourceFileToken)} className={sourceReplacement ? '' : 'vtm-confirm-action'}
        onClick={() => void preview()}>{state.busy === '比较协议来源' ? '正在比较…' : sourceReplacement ? '重新预览' : '预览替换影响'}</button>
      <div className="vtm-set-file">{selectedFile || selectedSourceName || '选择普通遥测 JSON。替换后保留当前来源 ID。'}</div>
    </div>
    {sourceReplacement && <ImpactPreview preview={sourceReplacement}/>}
  </div>;
}

const categories = [
  ['added', '新增'], ['modified', '修改'], ['deleted', '删除'],
  ['conflicts', '重复 ID'], ['affectedReferences', '页面引用'], ['receiverChannels', '接收通道'],
] as const;
type Category = typeof categories[number][0];
const priority: Category[] = ['conflicts', 'affectedReferences', 'receiverChannels', 'deleted', 'modified', 'added'];
const pageSize = 8;

export function sourceImpactWarnings(preview: Definition) {
  return categories.slice(3).filter(([key]) => preview[key].length).map(([, label]) => label);
}

export function SourceImpactCheck({ preview, acknowledged, onAcknowledge, disabled }: {
  preview: Definition; acknowledged: boolean; onAcknowledge(value: boolean): void; disabled: boolean;
}) {
  const warnings = sourceImpactWarnings(preview);
  return warnings.length ? <label className="vtm-set-ack">
    <input type="checkbox" checked={acknowledged} disabled={disabled} onChange={event => onAcknowledge(event.target.checked)}/>
    我已核对{warnings.join('、')}
  </label> : null;
}

function ImpactPreview({ preview }: { preview: Definition }) {
  const [active, setActive] = useState<Category>();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const current = active && preview[active].length ? active : priority.find(key => preview[key].length);
  const channels = current === 'receiverChannels';
  const references = current === 'affectedReferences';
  const highlight = useSearchHighlight(query);
  const rows = useMemo(() => {
    if (!current) return [];
    const matches = createSearchMatcher(query);
    const items: Array<string | Definition> = preview[current];
    return items.filter(item => matches(typeof item === 'string' ? [item] : [item.id, item.name, item.telemetryId, item.page]));
  }, [current, preview, query]);
  const lastPage = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
  const index = Math.min(page, lastPage);
  return <section className="vtm-set-impact" aria-label="替换影响">
    <div className="vtm-set-tools">
      <strong>替换影响</strong><span>保留来源 ID</span>
    </div>
    <div className="vtm-set-categories" role="group" aria-label="按类型查看明细">
      {categories.map(([key, label]) => <button key={key} type="button" data-category={key}
        aria-pressed={current === key} disabled={!preview[key].length}
        onClick={() => { setActive(key); setPage(0); setQuery(''); }}>
        {label}<b>{preview[key].length}</b>
      </button>)}
    </div>
    {current ? <div className="vtm-set-changes">
      <div className="vtm-set-tools">
        <input type="search" aria-label="筛选变更明细" value={query}
          placeholder={channels ? '搜索通道' : references ? '搜索遥测 ID 或页面' : '搜索遥测 ID 或名称'}
          onChange={event => { setQuery(event.target.value); setPage(0); }}/>
        <span aria-live="polite">{rows.length ? (index * pageSize + 1) + '–' + Math.min((index + 1) * pageSize, rows.length) + ' / ' + rows.length : '0 项'}</span>
        {lastPage > 0 && <>
          <button type="button" disabled={!index} onClick={() => setPage(index - 1)}>上一页</button>
          <button type="button" disabled={index === lastPage} onClick={() => setPage(index + 1)}>下一页</button>
        </>}
      </div>
      {rows.length ? <table aria-label={categories.find(([key]) => current === key)?.[1]}>
        <thead><tr>{!channels && <th>遥测 ID</th>}<th>{channels ? '通道名称' : references ? '引用页面' : '遥测名称'}</th></tr></thead>
        <tbody>{rows.slice(index * pageSize, (index + 1) * pageSize).map((item, i) =>
          <tr key={i}>{typeof item === 'string' ? <td>{highlight(item)}</td> : <>
            <td>{highlight(item.id ?? item.telemetryId)}</td><td>{highlight(item.name || item.page || '—')}</td>
          </>}</tr>)}</tbody>
      </table> : <div className="vtm-set-empty">未找到匹配项</div>}
    </div> : <div className="vtm-set-empty">没有检测到遥测变更或关联影响</div>}
  </section>;
}
