import React, { useEffect, useId, useState } from 'react';
import { isLive, move, statusLabels, statusTone, type Call, type QueueItem, type Run } from './model.js';

const FolderIcon = <svg aria-hidden="true" viewBox="0 0 16 16" width="13" height="13" fill="currentColor"><path d="M1.75 2.5A1.25 1.25 0 0 0 .5 3.75v8.5c0 .69.56 1.25 1.25 1.25h12.5c.69 0 1.25-.56 1.25-1.25V5.5c0-.69-.56-1.25-1.25-1.25H7.62L6.37 2.86A1.25 1.25 0 0 0 5.45 2.5H1.75Z"/></svg>;

type ContextMenuState = { x: number; y: number; queueItemId: string };

export function RunExplorer({
  modelId,
  queue,
  liveRuns,
  activeRunId,
  call,
  onRefresh,
  onStartQueueItem,
  onEditQueueItem,
  onSelectRun,
  onOpenReview,
  onQueueChanged,
}: {
  modelId: string;
  queue: QueueItem[];
  liveRuns: Run[];
  activeRunId?: string;
  call: Call;
  onRefresh(): void;
  onStartQueueItem(item: QueueItem): void;
  onEditQueueItem(item: QueueItem): void;
  onSelectRun(runId: string): void;
  onOpenReview(): void;
  onQueueChanged(): void;
}) {
  const [query, setQuery] = useState('');
  const [menu, setMenu] = useState<ContextMenuState>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const currentHeading = useId();
  const queueHeading = useId();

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
  const filteredQueue = queue.map((item, index) => ({ item, index })).filter(({ item }) =>
    `${item.name ?? ''} ${item.specificationId} Rev #${item.publicationRevision}`.toLocaleLowerCase().includes(keyword));
  const currentRuns = liveRuns.filter(run => isLive(run.status))
    .sort((a, b) => Number(b.mode === 'EXECUTE') - Number(a.mode === 'EXECUTE'));
  const currentlySending = currentRuns.some(run => run.mode === 'EXECUTE');
  const selectedRunId = currentRuns.some(run => run.runId === activeRunId) ? activeRunId : currentRuns[0]?.runId;
  const menuIndex = menu ? queue.findIndex(item => item.queueItemId === menu.queueItemId) : -1;
  const menuItem = queue[menuIndex];

  const updateQueue = async (method: string, args: Record<string, unknown>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await call(method, args);
      onQueueChanged();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const reorder = (index: number, to: number) => {
    const ordered = move(queue, index, to);
    if (ordered !== queue) void updateQueue('test.queue.reorder', { queueItemIds: ordered.map(item => item.queueItemId) });
  };

  const openMenu = (event: React.MouseEvent, queueItemId: string) => {
    event.preventDefault();
    event.stopPropagation();
    const x = Math.max(8, Math.min(event.clientX, window.innerWidth - 180));
    const y = Math.max(44, Math.min(event.clientY, window.innerHeight - 200));
    setMenu({ queueItemId, x, y });
  };

  return <section className="vt-run-explorer" aria-label="测试序列资源管理器">
    {!modelId ? <p className="vt-run-explorer-empty">请先在型号库选择测试型号。</p> : <div className="vt-run-explorer-sections">
      <section className="vt-run-explorer-group" aria-labelledby={currentHeading}>
        <h2 className="vt-run-group-heading" id={currentHeading}>当前执行 <small className="vt-run-count">{currentRuns.length}</small></h2>
        <div className="vt-run-explorer-list" data-list="current">
          {currentRuns.length ? currentRuns.map(run => {
            const name = run.name || run.specificationId || '测试运行';
            const status = statusLabels[run.status] ?? run.status;
            const mode = run.mode === 'JUDGE' ? '判读' : '执行';
            return <div key={run.runId} className={'vt-run-tree-row' + (selectedRunId === run.runId ? ' is-selected' : '')}>
              <button type="button" className="vt-run-tree-item" title={`${name} · ${mode} · ${status}`}
                aria-current={selectedRunId === run.runId ? 'true' : undefined} onClick={() => onSelectRun(run.runId)}>
                <i className="vt-run-status-dot" aria-hidden="true" data-tone={statusTone(run.status)}/>
                <span className="vt-run-item-name">{name}</span>
                <small className="vt-run-item-meta">{mode} · {status}</small>
              </button>
            </div>;
          }) : <p className="vt-run-explorer-hint">当前无运行中的测试</p>}
        </div>
      </section>
      <section className="vt-run-explorer-group vt-run-explorer-queue" aria-labelledby={queueHeading}>
        <h2 className="vt-run-group-heading" id={queueHeading}><span aria-hidden="true" className="vt-run-folder-icon">{FolderIcon}</span>待执行队列 <small className="vt-run-count">{queue.length}</small></h2>
        <div className="vt-run-explorer-search">
          <input aria-label="搜索待执行队列" placeholder="搜索待执行队列" value={query} onChange={event => setQuery(event.target.value)}/>
          <button type="button" title="刷新测试序列" aria-label="刷新测试序列" onClick={() => { setError(''); onRefresh(); }}>↻</button>
        </div>
        <div className="vt-run-explorer-list" data-list="queue">
          {error && <p className="vt-run-explorer-hint" role="alert">{error}</p>}
          {!filteredQueue.length ? <p className="vt-run-explorer-hint">{queue.length ? '没有匹配的队列项' : '暂无排队项'}</p> :
            filteredQueue.map(({ item, index }) => {
              const name = item.name || item.specificationId;
              return <div key={item.queueItemId} className="vt-run-tree-row" onContextMenu={event => openMenu(event, item.queueItemId)}>
                <button type="button" className="vt-run-tree-item" title={`${name} · Rev #${item.publicationRevision} · ${item.selectedSteps.length} 步`}
                  onClick={() => onEditQueueItem(item)}>
                  <span className="vt-run-seq-num">{index + 1}</span>
                  <span className="vt-run-item-name">{name}</span>
                  <small className="vt-run-item-meta">R{item.publicationRevision} · {item.selectedSteps.length} 步</small>
                </button>
                <button type="button" className="vt-run-row-action" title={currentlySending ? '已有主动执行运行中' : '核对后启动此队列项'}
                  aria-label={'启动 ' + name} disabled={busy || currentlySending} onClick={() => onStartQueueItem(item)}>▶</button>
              </div>;
            })}
        </div>
        <button type="button" className="vt-run-open-review" onClick={onOpenReview}>打开审核固化</button>
      </section>
    </div>}

    {menu && menuItem && <div className="vt-run-explorer-menu" role="menu" style={{ left: menu.x, top: menu.y }}>
        <button role="menuitem" disabled={busy || currentlySending} onClick={() => { setMenu(undefined); onStartQueueItem(menuItem); }}>启动执行…</button>
        <button role="menuitem" disabled={busy} onClick={() => { setMenu(undefined); onEditQueueItem(menuItem); }}>编辑步骤与预置…</button>
        <hr/>
        <button role="menuitem" disabled={busy || menuIndex === 0} onClick={() => { setMenu(undefined); reorder(menuIndex, menuIndex - 1); }}>上移</button>
        <button role="menuitem" disabled={busy || menuIndex >= queue.length - 1} onClick={() => { setMenu(undefined); reorder(menuIndex, menuIndex + 1); }}>下移</button>
        <hr/>
        <button role="menuitem" disabled={busy} onClick={() => { setMenu(undefined); void updateQueue('test.queue.remove', { queueItemId: menuItem.queueItemId }); }}>移出测试序列</button>
    </div>}
  </section>;
}
