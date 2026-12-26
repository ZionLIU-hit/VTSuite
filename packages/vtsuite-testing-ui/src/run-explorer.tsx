import { queueDecision } from './run-control.js';
import { useSearchHighlight } from '../../vtsuite-library-ui/src/search-highlight.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import { needsReception, startError, TelemetryStartAlert } from './start-alert.js';
import React, { useEffect, useId, useRef, useState } from 'react';
import { RecordExplorer } from './record-explorer.js';
import type { MonitorTarget } from './controller.js';
import { readableRunText } from './run-meta.js';
import { createPortal } from 'react-dom';
import { isLive, move, statusLabels, statusTone, type Call, type QueueItem, type Run } from './model.js';

const FolderIcon = <svg aria-hidden="true" viewBox="0 0 16 16" width="13" height="13" fill="currentColor"><path d="M1.75 2.5A1.25 1.25 0 0 0 .5 3.75v8.5c0 .69.56 1.25 1.25 1.25h12.5c.69 0 1.25-.56 1.25-1.25V5.5c0-.69-.56-1.25-1.25-1.25H7.62L6.37 2.86A1.25 1.25 0 0 0 5.45 2.5H1.75Z"/></svg>;

type ContextMenuState = { x: number; y: number; queueItemId: string; trigger?: HTMLButtonElement };
const endStrategyLabel = (item: QueueItem) => {
  const mode = item.endStrategy?.mode;
  if (mode === 'FIXED_DURATION') return `监视 ${item.endStrategy?.durationSeconds ?? Math.round((item.endStrategy?.durationMs ?? 0) / 1000)}s`;
  if (mode === 'MANUAL') return '人工结束';
  if (mode === 'UNTIL_CONDITION') return '条件结束';
  return '';
};
const queueMeta = (item: QueueItem) => {
  const send = item.sendCommands === false ? '只判读' : '本机发令';
  const end = endStrategyLabel(item);
  const steps = item.selectedSteps.length ? `${item.selectedSteps.length} 步` : '仅监视';
  return [`第 ${item.publicationRevision} 版`, steps, send, end].filter(Boolean).join(' · ');
};

export function RunExplorer({
  modelId,
  active = true,
  stopping = false,
  queue,
  liveRuns,
  activeRunId, monitorTarget, onSelectRecord, onReport, refreshTick,
  call,
  onRefresh,
  onStartQueueItem,
  onEditQueueItem,
  onSelectRun,
  onOpenReview,
  onQueueChanged,
}: {
  modelId: string;
  active?: boolean;
  stopping?: boolean;
  queue: QueueItem[];
  liveRuns: Run[];
  activeRunId?: string;
  monitorTarget?: MonitorTarget;
  onSelectRecord?(runId: string, previousRunId?: string): void;
  onReport?(ids: string[]): Promise<void>;
  refreshTick?: number;
  call: Call;
  onRefresh(): void;
  onStartQueueItem(item: QueueItem, signal: AbortSignal): void | Promise<Run | void>;
  onEditQueueItem(item: QueueItem): void;
  onSelectRun(runId: string): void;
  onOpenReview(): void;
  onQueueChanged(): void;
}) {
  const showingRecords = monitorTarget?.kind === 'record';
  const [query, setQuery] = useState('');
  const highlight = useSearchHighlight(query);
  const [menu, setMenu] = useState<ContextMenuState>();
  const [busy, setBusy] = useState(false);
  const [starting, setStarting] = useState('');
  const [autoMode, setAutoMode] = useState(false);
  const [autoRunning, setAutoRunning] = useState(false);
  const [stopOnFail, setStopOnFail] = useState(true);
  const [autoNotice, setAutoNotice] = useState('');
  const lastAutoRunId = useRef('');
  const pendingStart = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => { pendingStart.current?.abort(); setAutoRunning(false); }, [active, showingRecords, modelId]);
  const [error, setError] = useState('');
  const [dragIndex, setDragIndex] = useState<number>();
  const [dropPos, setDropPos] = useState<{ index: number; pos: 'before' | 'after' }>();
  const currentHeading = useId();
  const queueHeading = useId();
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => { if (!active || showingRecords) { setMenu(undefined); setError(''); } }, [active, showingRecords]);
  useEffect(() => {
    if (!menu) return;
    const menuElement = menuRef.current;
    const menuItems = () => [...(menuElement?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
    menuItems()[0]?.focus({ preventScroll: true });
    const close = (event: PointerEvent) => {
      if (event.target instanceof Node && (menuElement?.contains(event.target) || menu.trigger?.contains(event.target))) return;
      setMenu(undefined);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenu(undefined);
        menu.trigger?.focus({ preventScroll: true });
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || !menuElement?.contains(document.activeElement)) return;
      const items = menuItems();
      if (!items.length) return;
      const index = items.findIndex(item => item === document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (index + items.length + (event.key === 'ArrowDown' ? 1 : -1)) % items.length;
      event.preventDefault();
      items[next]?.focus({ preventScroll: true });
    };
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

  const matches = createSearchMatcher(query);
  const filteredQueue = queue.map((item, index) => ({ item, index })).filter(({ item }) =>
    matches([readableRunText(item.name) || '未命名细则', item.specificationId, 'Rev #' + item.publicationRevision,
      '第' + item.publicationRevision + '版', item.selectedSteps.length + '步']));
  const currentRuns = liveRuns.filter(run => isLive(run.status))
    .sort((a, b) => Number(b.mode === 'EXECUTE') - Number(a.mode === 'EXECUTE'));
  const currentlySending = currentRuns.some(run => run.mode === 'EXECUTE');
  const selectedRunId = currentRuns.some(run => run.runId === activeRunId) ? activeRunId : currentRuns[0]?.runId;
  const menuIndex = menu ? queue.findIndex(item => item.queueItemId === menu.queueItemId) : -1;
  const menuItem = active ? queue[menuIndex] : undefined;

  const start = async (item: QueueItem, automatic = false) => {
    const blocked = stopping || (!automatic && autoRunning) || (item.sendCommands !== false && currentlySending);
    if (!active || showingRecords || blocked || busy || pendingStart.current) return;
    const pending = new AbortController();
    pendingStart.current = pending;
    setMenu(undefined);
    setStarting(item.queueItemId);
    setBusy(true);
    setError('');
    try {
      const run = await onStartQueueItem(item, pending.signal);
      if (automatic && !pending.signal.aborted) {
        if (!run?.runId) {
          setAutoRunning(false);
          setAutoNotice('启动结果待核实，自动队列已暂停。');
        } else lastAutoRunId.current = run.runId;
      }
    } catch (reason) {
      if (!pending.signal.aborted) {
        setError(startError(reason));
        setAutoRunning(false);
        onRefresh();
      }
    } finally {
      pendingStart.current = undefined;
      setStarting('');
      setBusy(false);
    }
  };

  useEffect(() => {
    if (autoRunning && stopping) {
      pendingStart.current?.abort();
      lastAutoRunId.current = '';
      setAutoRunning(false);
      setAutoNotice('收到停止请求，自动队列已暂停。请核对运行和发令记录后手动开始。');
      return;
    }
    if (!autoRunning || !active || showingRecords || busy || pendingStart.current) return;
    if (lastAutoRunId.current) {
      const tracked = liveRuns.find(r => r.runId === lastAutoRunId.current);
      const decision = queueDecision(tracked, stopOnFail);
      if (decision === 'wait') {
        setAutoNotice(!tracked || !isLive(tracked.status) ? '等待核实前序任务的结束状态。' : '');
        return;
      }
      if (decision !== 'advance') {
        setAutoRunning(false);
        setAutoNotice(decision === 'uncertain' ? '发令状态待核实，自动队列已暂停。请核对发令记录，不会自动重发。'
          : decision === 'stopped' ? '前序任务已中止，自动队列已暂停。' : '前序任务未通过，自动队列已暂停。');
        return;
      }
      // A fresh terminal result can precede the queue refresh. Never launch the same item twice.
      if (tracked?.queueItemId && queue.some(item => item.queueItemId === tracked.queueItemId)) return;
      lastAutoRunId.current = '';
      setAutoNotice('');
    }
    const executing = currentRuns.find(r => r.mode === 'EXECUTE');
    if (executing) {
      lastAutoRunId.current = executing.runId;
      return;
    }
    if (!queue.length) {
      setAutoRunning(false);
      setAutoNotice('队列中所有测试已执行完成。');
      return;
    }
    void start(queue[0], true);
  }, [autoRunning, active, showingRecords, busy, queue, liveRuns, currentRuns, stopping, stopOnFail]);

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

  const openMenu = (queueItemId: string, clientX: number, clientY: number, trigger?: HTMLButtonElement) => {
    const x = Math.max(8, Math.min(clientX, window.innerWidth - 180));
    const y = Math.max(8, Math.min(clientY, window.innerHeight - 200));
    setMenu({ queueItemId, x, y, trigger });
  };

  return <section className="vt-run-explorer" aria-label="测试序列资源管理器">
    {!modelId ? <p className="vt-run-explorer-empty">请先在型号库选择测试型号。</p> : <>
      <div className="vt-run-nav" role="group" aria-label="运行监视导航">
        <button type="button" aria-pressed={!showingRecords} onClick={() => {
          if (showingRecords) onSelectRun(selectedRunId ?? '');
        }}>运行台{currentRuns.length > 0 && <small>{currentRuns.length}</small>}</button>
        <button type="button" aria-pressed={showingRecords} onClick={() => {
          if (!showingRecords) onSelectRecord?.('');
        }}>历史记录</button>
      </div>
      {showingRecords && onSelectRecord ? <RecordExplorer modelId={modelId} call={call}
        target={monitorTarget} active={active} refreshTick={refreshTick} select={onSelectRecord} onReport={onReport}/> :
      <div className="vt-run-explorer-sections">
      <section className="vt-run-explorer-group" aria-labelledby={currentHeading}>
        <h2 className="vt-run-group-heading" id={currentHeading}>当前执行 <small className="vt-run-count">{currentRuns.length}</small></h2>
        <div className="vt-run-explorer-list" data-list="current">
          {currentRuns.length ? currentRuns.map(run => {
            const name = readableRunText(run.name) || '测试运行';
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
        <h2 className="vt-run-group-heading" id={queueHeading}>
          <span aria-hidden="true" className="vt-run-folder-icon">{FolderIcon}</span>
          <span>待执行队列</span>
          <span className="vt-run-heading-actions">
            {queue.length > 0 && (
              <button type="button" className="vt-run-head-btn" disabled={busy || autoRunning}
                title="清空待执行队列" onClick={() => void updateQueue('test.queue.clear', {})}>清空</button>
            )}
            <button type="button" className="vt-run-head-icon" title="刷新测试序列" aria-label="刷新测试序列"
              onClick={() => { setError(''); onRefresh(); }}>↻</button>
          </span>
          <small className="vt-run-count">{queue.length}</small>
        </h2>
        <div className="vt-run-explorer-search">
          <input aria-label="搜索待执行队列" placeholder="搜索待执行队列" title="多个关键词用空格分隔" value={query} onChange={event => setQuery(event.target.value)}/>
        </div>
        <div className="vt-run-queue-controls">
          <label className="vt-run-queue-check">
            <input type="checkbox" checked={autoMode} onChange={e => { setAutoMode(e.target.checked); if (!e.target.checked) setAutoRunning(false); setAutoNotice(''); }}/>
            <span>自动连续</span>
          </label>
          {autoMode && <>
            <label className="vt-run-queue-check">
              <input type="checkbox" checked={stopOnFail} onChange={e => setStopOnFail(e.target.checked)}/>
              <span>失败暂停</span>
            </label>
            <button type="button" className="vt-run-queue-btn is-primary" disabled={busy || (!autoRunning && (stopping || !queue.length))} onClick={() => {
              setAutoNotice('');
              if (autoRunning) { setAutoRunning(false); lastAutoRunId.current = ''; }
              else { lastAutoRunId.current = ''; setAutoRunning(true); }
            }}>{autoRunning ? '暂停' : '开始'}</button>
          </>}
        </div>
        {autoNotice && <p className="vt-run-explorer-hint" role="status">{autoNotice}</p>}
        <div className="vt-run-explorer-list" data-list="queue">
          {error && (needsReception(error)
            ? active && <TelemetryStartAlert dismiss={() => setError('')}/>
            : <p className="vt-run-explorer-hint" role="alert">{error}</p>)}
          {!filteredQueue.length ? <p className="vt-run-explorer-hint">{queue.length ? '没有匹配的队列项' : '暂无排队项'}</p> :
            filteredQueue.map(({ item, index }) => {
              const name = readableRunText(item.name) || '未命名细则';
              const canDrag = !busy && !query.trim();
              return <div key={item.queueItemId} className="vt-run-tree-row"
                data-drop-pos={dropPos?.index === index ? dropPos.pos : undefined}
                draggable={canDrag}
                onDragStart={canDrag ? event => {
                  event.dataTransfer.setData('text/plain', String(index));
                  event.dataTransfer.effectAllowed = 'move';
                  setDragIndex(index);
                } : undefined}
                onDragOver={canDrag && dragIndex !== undefined ? event => {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  const rect = event.currentTarget.getBoundingClientRect();
                  const pos = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                  if (dropPos?.index !== index || dropPos.pos !== pos) setDropPos({ index, pos });
                } : undefined}
                onDrop={canDrag && dragIndex !== undefined ? event => {
                  event.preventDefault();
                  const from = dragIndex;
                  const pos = dropPos?.index === index ? dropPos.pos : 'after';
                  let targetIdx = pos === 'after' ? index + 1 : index;
                  if (from < targetIdx) targetIdx -= 1;
                  setDragIndex(undefined);
                  setDropPos(undefined);
                  if (from !== targetIdx) reorder(from, Math.max(0, Math.min(targetIdx, queue.length - 1)));
                } : undefined}
                onDragEnd={() => { setDragIndex(undefined); setDropPos(undefined); }}
                onContextMenu={event => {
                event.preventDefault();
                event.stopPropagation();
                const trigger = event.currentTarget.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]') ?? undefined;
                openMenu(item.queueItemId, event.clientX, event.clientY, trigger);
              }}>
                <button type="button" className="vt-run-tree-item" title={`${name} · ${queueMeta(item)}`}
                  disabled={busy} onClick={() => onEditQueueItem(item)}>
                  <span className="vt-run-seq-num">{index + 1}</span>
                  <span className="vt-run-item-name">{highlight(name)}</span>
                  <small className="vt-run-item-meta">{highlight(queueMeta(item))}</small>
                </button>
                <div className="vt-run-row-actions">
                  <button type="button" className="vt-run-row-action vt-run-start"
                    title={item.sendCommands !== false && currentlySending ? '已有主动执行运行中' : (item.sendCommands === false ? '以只判读模式启动 ' : '授权并立即启动 ') + name}
                    aria-label={'启动 ' + name} disabled={busy || stopping || autoRunning || (item.sendCommands !== false && currentlySending) || !active} onClick={() => void start(item)}>
                    {starting === item.queueItemId ? '启动中' : '启动'}
                  </button>
                  <button type="button" className="vt-run-row-action" disabled={busy} title="更多队列操作" aria-label={'更多操作 ' + name} aria-haspopup="menu"
                    aria-expanded={menu?.queueItemId === item.queueItemId} aria-controls={menu?.queueItemId === item.queueItemId ? menuId : undefined}
                    onClick={event => {
                      if (menu?.queueItemId === item.queueItemId) { setMenu(undefined); return; }
                      const trigger = event.currentTarget;
                      const bounds = trigger.getBoundingClientRect();
                      openMenu(item.queueItemId, bounds.left, bounds.bottom + 4, trigger);
                    }}>⋯</button>
                </div>
              </div>;
            })}
        </div>
        <button type="button" className="vt-run-open-review" onClick={onOpenReview}>打开审核固化</button>
      </section>
    </div>}</>}

    {menu && menuItem && createPortal(<div className="vt-run-explorer-menu" ref={menuRef} id={menuId}
      role="menu" aria-label={`${menuItem.name || menuItem.specificationId} 队列操作`} style={{ left: menu.x, top: menu.y }}>
        <button role="menuitem" disabled={busy || stopping || autoRunning || currentlySending} onClick={() => void start(menuItem)}>启动执行</button>
        <button role="menuitem" disabled={busy} onClick={() => { setMenu(undefined); onEditQueueItem(menuItem); }}>编辑步骤与预置…</button>
        <hr/>
        <button role="menuitem" disabled={busy || menuIndex === 0} onClick={() => { setMenu(undefined); reorder(menuIndex, menuIndex - 1); }}>上移</button>
        <button role="menuitem" disabled={busy || menuIndex >= queue.length - 1} onClick={() => { setMenu(undefined); reorder(menuIndex, menuIndex + 1); }}>下移</button>
        <hr/>
        <button role="menuitem" disabled={busy} onClick={() => { setMenu(undefined); void updateQueue('test.queue.remove', { queueItemId: menuItem.queueItemId }); }}>移出测试序列</button>
    </div>, document.body)}
  </section>;
}
