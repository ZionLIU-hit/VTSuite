import React from 'react';
import { uiResourceId, type UiResult, type UiSource } from './remote.js';

type Props = {
  sources: UiSource[]; status?: UiResult; busy: boolean; collapsed: boolean;
  toggle(): void; pick(): void; select(source: UiSource, force: boolean): void;
  locate(source: UiSource): void; remove(source: UiSource): void;
  menu(event: React.MouseEvent, source: UiSource): void;
};

export function FirmwareGroup({ sources, status, busy, collapsed, toggle, pick, select, locate, remove, menu }: Props) {
  const active = status?.status === 'OK' && status.resourceId
    ? sources.find(row => uiResourceId(row.id) === status.resourceId) : undefined;
  const alternatives = sources.filter(row => row !== active);
  const rowFor = (row: UiSource) => {
    const current = row === active;
    const state = !row.exists || (current && status?.parseState === 'UNAVAILABLE') ? '不可访问'
      : current && status?.parseState === 'STALE' ? '文件已变化，需重新解析'
      : current ? '当前固件' : '';
    return <article className="vt-source vt-firmware-source" key={row.id}>
      <div className="vt-source-detail">
        <div><strong title={row.absolutePath}>{row.displayName || row.absolutePath.split(/[\\/]/).at(-1)}</strong>
          {state && <span className={'vt-status ' + (state === '当前固件' ? '' : 'warning')}>{state}</span>}
          {current && <small>{Number(status?.symbolCount ?? 0)} 个符号</small>}
        </div>
        <small title={row.absolutePath}>{row.absolutePath}</small>
      </div>
      <div className="vt-source-actions">
        <button disabled={!row.exists || busy} onClick={() => select(row, current)}>
          {current ? '重新解析' : active ? '替换当前固件' : '设为当前固件'}
        </button>
        <button disabled={!row.exists} onClick={() => locate(row)}>定位</button>
        <button className="vt-danger" disabled={busy} onClick={() => remove(row)}>取消登记</button>
        <button aria-label={'资源操作 ' + (row.displayName || row.absolutePath)} title="资源操作"
          aria-haspopup="menu" onClick={event => menu(event, row)}>⋯</button>
      </div>
    </article>;
  };
  return <section className="vt-resource-group vt-firmware-group">
    <header>
      <button className="vt-group-toggle" aria-expanded={!collapsed} onClick={toggle}>
        <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span><h3>固件与符号</h3>
      </button>
      <button disabled={busy} onClick={pick}>{active ? '更换固件…' : '导入固件…'}</button>
    </header>
    {!collapsed && <>
      {active ? rowFor(active) : <p className="vt-group-empty">{!status ? '正在读取当前固件…'
        : status.status !== 'OK' ? '遥控服务不可用，暂时无法读取当前固件。'
        : '尚未选择当前固件，可导入 OUT、ELF 或 AXF 文件。'}</p>}
      {alternatives.length > 0 && <details className="vt-firmware-alternatives">
        <summary>已登记的其他来源（{alternatives.length}）</summary>
        {alternatives.map(rowFor)}
      </details>}
    </>}
  </section>;
}
