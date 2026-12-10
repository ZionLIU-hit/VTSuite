import React, { useEffect, useMemo, useState } from 'react';
import { isLive, move, statusTone, type Call, type Publication, type QueueItem, type Run } from './model.js';
import type { LaunchMode } from './review.js';

const FolderIcon = <svg aria-hidden="true" viewBox="0 0 16 16" width="13" height="13" fill="currentColor"><path d="M1.75 2.5A1.25 1.25 0 0 0 .5 3.75v8.5c0 .69.56 1.25 1.25 1.25h12.5c.69 0 1.25-.56 1.25-1.25V5.5c0-.69-.56-1.25-1.25-1.25H7.62L6.37 2.86A1.25 1.25 0 0 0 5.45 2.5H1.75Z"/></svg>;

type ContextMenuState =
  | { kind: 'queue'; x: number; y: number; item: QueueItem; index: number }
  | { kind: 'pub'; x: number; y: number; publication: Publication };

export function RunExplorer({
  modelId,
  queue,
  liveRuns,
  activeRunId,
  catalogPublications,
  call,
  onRefresh,
  onStartQueueItem,
  onEditQueueItem,
  onLaunchPublication,
  onSelectRun,
  onOpenSpec,
  onQueueChanged,
}: {
  modelId: string;
  queue: QueueItem[];
  liveRuns: Run[];
  activeRunId?: string;
  catalogPublications: Publication[];
  call: Call;
  onRefresh(): void;
  onStartQueueItem(item: QueueItem): void;
  onEditQueueItem(item: QueueItem): void;
  onLaunchPublication(mode: LaunchMode, publication: Publication): void;
  onSelectRun(runId: string): void;
  onOpenSpec(specificationId: string): void;
  onQueueChanged(): void;
}) {
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<ContextMenuState>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!menu) return;
    const close = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('.vt-run-explorer-menu')) setMenu(undefined);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenu(undefined); };
    const onBlur = () => setMenu(undefined);
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointerdown', close, true);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', onBlur);
    };
  }, [menu]);

  const keyword = query.trim().toLocaleLowerCase();
  const matches = (text: string) => !keyword || text.toLocaleLowerCase().includes(keyword);

  const latestPublications = useMemo(() => {
    const map = new Map<string, Publication>();
    for (const pub of catalogPublications) {
      const existing = map.get(pub.specification_id);
      if (!existing || pub.publication_revision > existing.publication_revision) {
        map.set(pub.specification_id, pub);
      }
    }
    return [...map.values()].sort((a, b) => String(a.name ?? a.specification_id).localeCompare(String(b.name ?? b.specification_id), 'zh-CN'));
  }, [catalogPublications]);

  const filteredQueue = queue.filter(item => matches(`${item.name ?? ''} ${item.specificationId} Rev #${item.publicationRevision}`));
  const filteredPubs = latestPublications.filter(pub => matches(`${pub.name ?? pub.specification?.name ?? ''} ${pub.specification_id} Rev #${pub.publication_revision}`));
  const filteredRuns = liveRuns.filter(run => matches(`${run.name ?? ''} ${run.specificationId ?? ''} ${run.status}`));
  const currentlySending = liveRuns.some(run => run.mode === 'EXECUTE' && isLive(run.status));

  const toggleGroup = (key: string) => setCollapsed(prev => ({ ...prev, [key]: !prev[key] }));

  const reorder = async (index: number, to: number) => {
    if (busy) return;
    const ordered = move(queue, index, to);
    if (ordered === queue) return;
    setBusy(true);
    try {
      await call('test.queue.reorder', { queueItemIds: ordered.map(item => item.queueItemId) });
      onQueueChanged();
    } finally {
      setBusy(false);
    }
  };

  const removeItem = async (queueItemId: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await call('test.queue.remove', { queueItemId });
      onQueueChanged();
    } finally {
      setBusy(false);
    }
  };

  const openMenu = (event: React.MouseEvent, next: ContextMenuState) => {
    event.preventDefault();
    event.stopPropagation();
    const x = Math.max(8, Math.min(event.clientX, window.innerWidth - 180));
    const y = Math.max(44, Math.min(event.clientY, window.innerHeight - 200));
    setMenu({ ...next, x, y });
  };

  return <section className="vt-run-explorer" aria-label="测试序列资源管理器">
    <div className="vt-run-explorer-search">
      <input aria-label="搜索测试序列或细则" placeholder="搜索测试序列或细则" value={query} onChange={event => setQuery(event.target.value)}/>
      <button type="button" title="刷新序列与细则" aria-label="刷新" disabled={!modelId} onClick={onRefresh}>↻</button>
    </div>

    {!modelId ? <p className="vt-run-explorer-empty">请先在型号库选择测试型号。</p> : <div className="vt-run-explorer-tree" role="tree">
      <section className="vt-run-tree-group" role="treeitem" aria-expanded={!collapsed.queue}>
        <button type="button" className="vt-run-tree-folder" onClick={() => toggleGroup('queue')}>
          <span className="vt-run-chevron" aria-hidden="true">{collapsed.queue ? '▸' : '▾'}</span>
          <span className="vt-run-folder-icon" aria-hidden="true">{FolderIcon}</span>
          <span className="vt-run-folder-name">测试序列</span>
          <small className="vt-run-count">{filteredQueue.length}</small>
        </button>
        {!collapsed.queue && <div className="vt-run-tree-children" role="group">
          {!filteredQueue.length ? <p className="vt-run-explorer-hint">暂无排队项，可从下方细则加入</p>
            : filteredQueue.map((item, idx) => {
              const realIndex = queue.findIndex(q => q.queueItemId === item.queueItemId);
              return <div key={item.queueItemId} className="vt-run-tree-row" role="treeitem"
                onContextMenu={event => openMenu(event, { kind: 'queue', x: event.clientX, y: event.clientY, item, index: realIndex })}>
                <button type="button" className="vt-run-tree-item" title={`${item.name || item.specificationId} · Rev #${item.publicationRevision} · ${item.selectedSteps.length} 步\n双击直接启动`}
                  onDoubleClick={() => { if (!currentlySending) onStartQueueItem(item); }}
                  onClick={() => onEditQueueItem(item)}>
                  <span className="vt-run-seq-num">{idx + 1}</span>
                  <span className="vt-run-item-name">{item.name || item.specificationId}</span>
                  <small className="vt-run-item-meta">R{item.publicationRevision}·{item.selectedSteps.length}步</small>
                </button>
                <button type="button" className="vt-run-row-action" title={currentlySending ? '已有主动执行运行中' : '直接启动此序列'}
                  aria-label="启动序列" disabled={busy || currentlySending} onClick={() => onStartQueueItem(item)}>▶</button>
              </div>;
            })}
        </div>}
      </section>

      <section className="vt-run-tree-group" role="treeitem" aria-expanded={!collapsed.pubs}>
        <button type="button" className="vt-run-tree-folder" onClick={() => toggleGroup('pubs')}>
          <span className="vt-run-chevron" aria-hidden="true">{collapsed.pubs ? '▸' : '▾'}</span>
          <span className="vt-run-folder-icon" aria-hidden="true">{FolderIcon}</span>
          <span className="vt-run-folder-name">已固化细则</span>
          <small className="vt-run-count">{filteredPubs.length}</small>
        </button>
        {!collapsed.pubs && <div className="vt-run-tree-children" role="group">
          {!filteredPubs.length ? <p className="vt-run-explorer-hint">暂无已固化发布的细则</p>
            : filteredPubs.map(pub => {
              const name = String(pub.name ?? pub.specification?.name ?? pub.specification_id);
              return <div key={pub.specification_id} className="vt-run-tree-row" role="treeitem"
                onContextMenu={event => openMenu(event, { kind: 'pub', x: event.clientX, y: event.clientY, publication: pub })}>
                <button type="button" className="vt-run-tree-item" title={`${name} · Rev #${pub.publication_revision}\n双击加入测试序列，右键更多操作`}
                  onDoubleClick={() => onLaunchPublication('queue', pub)}
                  onClick={() => onLaunchPublication('direct', pub)}>
                  <span className="vt-run-item-name">{name}</span>
                  <small className="vt-run-item-meta">Rev #{pub.publication_revision}</small>
                </button>
                <button type="button" className="vt-run-row-action" title="加入测试序列" aria-label="加入测试序列"
                  onClick={() => onLaunchPublication('queue', pub)}>＋</button>
              </div>;
            })}
        </div>}
      </section>

      <section className="vt-run-tree-group" role="treeitem" aria-expanded={!collapsed.runs}>
        <button type="button" className="vt-run-tree-folder" onClick={() => toggleGroup('runs')}>
          <span className="vt-run-chevron" aria-hidden="true">{collapsed.runs ? '▸' : '▾'}</span>
          <span className="vt-run-folder-icon" aria-hidden="true">{FolderIcon}</span>
          <span className="vt-run-folder-name">运行会话</span>
          <small className="vt-run-count">{filteredRuns.length}</small>
        </button>
        {!collapsed.runs && <div className="vt-run-tree-children" role="group">
          {!filteredRuns.length ? <p className="vt-run-explorer-hint">当前无运行中的测试</p>
            : filteredRuns.map(run => <div key={run.runId} className={'vt-run-tree-row' + (activeRunId === run.runId ? ' is-selected' : '')} role="treeitem">
              <button type="button" className="vt-run-tree-item" onClick={() => onSelectRun(run.runId)}>
                <i className="vt-run-status-dot" data-tone={statusTone(run.status)}/>
                <span className="vt-run-item-name">{run.name || run.specificationId || '测试运行'}</span>
                <small className="vt-run-item-meta">{run.mode === 'JUDGE' ? '判读' : '执行'}</small>
              </button>
            </div>)}
        </div>}
      </section>
    </div>}

    {menu && <div className="vt-run-explorer-menu" role="menu" style={{ left: menu.x, top: menu.y }}>
      {menu.kind === 'queue' && <>
        <button role="menuitem" disabled={currentlySending} onClick={() => { const item = menu.item; setMenu(undefined); onStartQueueItem(item); }}>启动执行…</button>
        <button role="menuitem" onClick={() => { const item = menu.item; setMenu(undefined); onEditQueueItem(item); }}>编辑步骤与预置…</button>
        <hr/>
        <button role="menuitem" disabled={menu.index <= 0} onClick={() => { const i = menu.index; setMenu(undefined); void reorder(i, i - 1); }}>上移</button>
        <button role="menuitem" disabled={menu.index < 0 || menu.index >= queue.length - 1} onClick={() => { const i = menu.index; setMenu(undefined); void reorder(i, i + 1); }}>下移</button>
        <hr/>
        <button role="menuitem" onClick={() => { const id = menu.item.queueItemId; setMenu(undefined); void removeItem(id); }}>移出测试序列</button>
      </>}
      {menu.kind === 'pub' && <>
        <button role="menuitem" onClick={() => { const pub = menu.publication; setMenu(undefined); onLaunchPublication('direct', pub); }}>直接执行…</button>
        <button role="menuitem" onClick={() => { const pub = menu.publication; setMenu(undefined); onLaunchPublication('judge', pub); }}>启动伴随判读…</button>
        <button role="menuitem" onClick={() => { const pub = menu.publication; setMenu(undefined); onLaunchPublication('queue', pub); }}>加入测试序列…</button>
        <hr/>
        <button role="menuitem" onClick={() => { const id = menu.publication.specification_id; setMenu(undefined); onOpenSpec(id); }}>在测试细则中查看</button>
      </>}
    </div>}
  </section>;
}
