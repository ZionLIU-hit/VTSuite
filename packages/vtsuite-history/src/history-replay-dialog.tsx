import { watchHistoryPaint } from './history-paint.js';
import React, { useEffect, useId, useRef, useState } from 'react';
import type { HistoryReplayDisplaySession, HistoryReplayRestoreResult } from '../../vtsuite-library-ui/src/workbench.js';
import type { HistoryReplayAgentCommand } from './controller.js';
import { downloadHistoryDiagnostics, HistoryDialog } from './history-dialog.js';
import type { HistoryCall, HistoryResult } from './remote.js';
import {
  historyReplayCloseRequest,
  historyReplaySnapshot,
  replayDateTimeInput,
  replayFraction,
  replayNsFromDateTimeInput,
  replayRange,
  replayStepNs,
  replayTimeAt,
  replayTimeLabel,
  type HistoryReplaySnapshot,
} from './history-replay.js';

export interface HistoryReplayDialogProps {
  queryId: string;
  initialTargetNs?: string;
  request: HistoryCall;
  beginDisplay?: () => HistoryReplayDisplaySession | undefined;
  command?: HistoryReplayAgentCommand;
  onAgentCommandFinished?(command: HistoryReplayAgentCommand, status: 'completed' | 'failed', result: Record<string, unknown>, message?: string): void | Promise<void>;
  onClose(outcome?: ReplayCloseResult): void | Promise<void>;
}

type ReplayCloseResult = {
  replayId: string;
  restore?: HistoryReplayRestoreResult;
  error?: string;
};

function visibleElement(element: HTMLElement | null | undefined) {
  if (!element) return false;
  const bounds = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  return bounds.width > 0 && bounds.height > 0 && style.display !== 'none'
    && style.visibility !== 'hidden' && style.opacity !== '0';
}

function waitForHistoryReplayRender(queryId: string, replayId: string, timeNs: string, telemetryIds: string[], signal: AbortSignal, requireTelemetry: boolean) {
  return new Promise<void>((resolve, reject) => {
    let timer: number | undefined;
    let frame = 0;
    let settled = false;
    let stopPaintProbe: (() => void) | undefined;
    const cleanup = () => {
      stopPaintProbe?.();
      observer.disconnect();
      if (timer !== undefined) window.clearTimeout(timer);
      if (frame) cancelAnimationFrame(frame);
      signal.removeEventListener('abort', onAbort);
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error); else resolve();
    };
    const onAbort = () => finish(new Error('等待历史回放渲染时已取消。'));
    const check = () => {
      if (signal.aborted) { onAbort(); return; }
      const dock = [...document.querySelectorAll<HTMLElement>('[data-testid="history-replay-dock"]')]
        .find(element => element.dataset.queryId === queryId && element.dataset.replayId === replayId
          && element.dataset.timeNs === timeNs);
      const telemetry = document.querySelector<HTMLElement>('[data-testid="telemetry-live-workspace"]');
      const valuesVisible = telemetryIds.length > 0 && telemetry
        && [...telemetry.querySelectorAll<HTMLElement>('[data-telemetry-id]')]
          .some(element => telemetryIds.includes(element.dataset.telemetryId ?? ''));
      if (!visibleElement(dock) || requireTelemetry && (!visibleElement(telemetry)
          || telemetry?.dataset.historyReplay !== 'true' || !valuesVisible)) return;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          frame = 0;
          check();
          if (settled) return;
          const currentDock = [...document.querySelectorAll<HTMLElement>('[data-testid="history-replay-dock"]')]
            .find(element => element.dataset.queryId === queryId && element.dataset.replayId === replayId
              && element.dataset.timeNs === timeNs);
          const currentTelemetry = document.querySelector<HTMLElement>('[data-testid="telemetry-live-workspace"]');
          const currentValuesVisible = telemetryIds.length > 0 && currentTelemetry
            && [...currentTelemetry.querySelectorAll<HTMLElement>('[data-telemetry-id]')]
              .some(element => telemetryIds.includes(element.dataset.telemetryId ?? ''));
          if (visibleElement(currentDock) && (!requireTelemetry || visibleElement(currentTelemetry)
              && currentTelemetry?.dataset.historyReplay === 'true' && currentValuesVisible)) finish();
        });
      });
    };
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['data-query-id', 'data-replay-id', 'data-time-ns', 'data-history-replay'] });
    signal.addEventListener('abort', onAbort, { once: true });
    stopPaintProbe = watchHistoryPaint(window, finish);
    timer = window.setTimeout(() => finish(new Error('历史回放 dock 或遥测显示没有完成可见渲染。')), 12_000);
    check();
  });
}

function waitForHistoryReplayClose(queryId: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    let timer: number | undefined;
    let settled = false;
    const cleanup = () => {
      observer.disconnect();
      if (timer !== undefined) window.clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error); else resolve();
    };
    const onAbort = () => finish(new Error('等待历史回放退出渲染时已取消。'));
    const check = () => {
      if (signal.aborted) { onAbort(); return; }
      const dock = [...document.querySelectorAll<HTMLElement>('[data-testid="history-replay-dock"]')]
        .some(element => element.dataset.queryId === queryId);
      const telemetry = document.querySelector<HTMLElement>('[data-testid="telemetry-live-workspace"]');
      if (!dock && telemetry?.dataset.historyReplay !== 'true') finish();
    };
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['data-query-id', 'data-history-replay'] });
    signal.addEventListener('abort', onAbort, { once: true });
    timer = window.setTimeout(() => finish(new Error('历史回放 dock 没有完成退出渲染。')), 12_000);
    check();
  });
}

export function HistoryReplayDialog({ queryId, initialTargetNs, request, beginDisplay, command, onAgentCommandFinished, onClose }: HistoryReplayDialogProps) {
  const requestRef = useRef(request);
  const beginDisplayRef = useRef(beginDisplay);
  const onCloseRef = useRef(onClose);
  const onAgentCommandFinishedRef = useRef(onAgentCommandFinished);
  requestRef.current = request;
  beginDisplayRef.current = beginDisplay;
  onCloseRef.current = onClose;
  onAgentCommandFinishedRef.current = onAgentCommandFinished;
  const [snapshot, setSnapshot] = useState<HistoryReplaySnapshot>();
  const snapshotRef = useRef<HistoryReplaySnapshot>();
  snapshotRef.current = snapshot;
  const [timelineId, setTimelineId] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const [stepSeconds, setStepSeconds] = useState('1');
  const stepChoicesId = useId();
  const [timeInput, setTimeInput] = useState('');
  const [sliderPreview, setSliderPreview] = useState<number>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [diagnosticsMessage, setDiagnosticsMessage] = useState('');
  const [preparingInterval, setPreparingInterval] = useState(false);
  const [intervalReady, setIntervalReady] = useState(false);
  const [displayLinked, setDisplayLinked] = useState(false);
  const [displayValueCount, setDisplayValueCount] = useState(0);
  const [dockBounds, setDockBounds] = useState(() => ({
    left: 56, width: Math.max(320, (typeof window === 'undefined' ? 1024 : window.innerWidth) - 56), bottom: undefined as number | undefined,
  }));
  const replayIdRef = useRef('');
  const initialOpenCommandRef = useRef(command?.command === 'open' ? command : undefined);
  const handledCommandRef = useRef(initialOpenCommandRef.current?.requestId ?? '');
  const agentDisplayLinkedRef = useRef(false);
  const seekErrorRef = useRef('');
  const displaySessionRef = useRef<HistoryReplayDisplaySession>();
  const openAbortRef = useRef<AbortController>();
  const seekAbortRef = useRef<AbortController>();
  const prepareAbortRef = useRef<AbortController>();
  const playbackTimerRef = useRef<number>();
  const playingRef = useRef(false);
  const releasePromiseRef = useRef<Promise<ReplayCloseResult>>();

  const releaseReplay = (agentCommand?: HistoryReplayAgentCommand): Promise<ReplayCloseResult> => {
    if (releasePromiseRef.current) return releasePromiseRef.current;
    const work = (async (): Promise<ReplayCloseResult> => {
      playingRef.current = false;
      setPlaying(false);
      if (playbackTimerRef.current !== undefined) window.clearTimeout(playbackTimerRef.current);
      playbackTimerRef.current = undefined;
      seekAbortRef.current?.abort();
      seekAbortRef.current = undefined;
      prepareAbortRef.current?.abort();
      const session = displaySessionRef.current;
      displaySessionRef.current = undefined;
      const replayId = replayIdRef.current;
      replayIdRef.current = '';
      let restore: HistoryReplayRestoreResult | undefined;
      let message = '';
      try { if (session) restore = await session.restore(); }
      catch (reason) { message = reason instanceof Error ? reason.message : String(reason); }
      try {
        if (replayId) {
          const result = await requestRef.current('query.replay.close', historyReplayCloseRequest(queryId, replayId, agentCommand));
          if (result.status !== 'OK') throw new Error(result.message ?? '关闭历史回放失败。');
        }
      } catch (reason) { message ||= reason instanceof Error ? reason.message : String(reason); }
      return { replayId, restore, ...(message ? { error: message } : {}) };
    })();
    releasePromiseRef.current = work;
    return work;
  };

  const exitReplay = async (agentCommand?: HistoryReplayAgentCommand) => {
    const outcome = await releaseReplay(agentCommand);
    try { await onCloseRef.current(outcome); }
    catch (reason) { return { ...outcome, error: outcome.error || (reason instanceof Error ? reason.message : String(reason)) }; }
    return outcome;
  };

  const finishAgentCommand = async (agentCommand: HistoryReplayAgentCommand, status: 'completed' | 'failed', result: Record<string, unknown>, message?: string) => {
    await onAgentCommandFinishedRef.current?.(agentCommand, status, result, message);
  };

  useEffect(() => {
    let disposed = false;
    const abort = new AbortController();
    const agentOpen = initialOpenCommandRef.current;
    openAbortRef.current = abort;
    setLoading(true);
    setError('');
    const open = async () => {
      try {
        const result = await requestRef.current('query.replay.open', {
          queryId, ...(agentOpen ? { agentRequestId: agentOpen.requestId } : {}),
        }, abort.signal);
        if (result.status !== 'OK') throw new Error(result.message ?? '无法打开历史回放。');
        let next = historyReplaySnapshot(result);
        if (!next.replayId) throw new Error('历史回放没有返回会话标识。');
        replayIdRef.current = next.replayId;
        if (disposed) {
          replayIdRef.current = '';
          void requestRef.current('query.replay.close', historyReplayCloseRequest(queryId, next.replayId)).catch(() => {});
          return;
        }
        const initialRange = replayRange(next, next.timelineId);
        if (!agentOpen && initialTargetNs && initialRange) {
          const requested = BigInt(initialTargetNs);
          const start = BigInt(initialRange.fromNs), end = BigInt(initialRange.toNs);
          const targetNs = (requested < start ? start : requested > end ? end : requested).toString();
          if (targetNs !== next.currentNs) {
            const atStart = await requestRef.current('query.replay.seek', {
              queryId, replayId: next.replayId, timelineId: next.timelineId, targetNs, mode: 'jump',
            }, abort.signal);
            if (disposed) return;
            if (atStart.status !== 'OK') throw new Error(atStart.message ?? '无法定位到当前绘图起点。');
            const located = historyReplaySnapshot(atStart, next.replayId);
            next = { ...next, ...located, timelines: located.timelines.length ? located.timelines : next.timelines };
          }
        }
        let session: HistoryReplayDisplaySession | undefined;
        let providerError = '';
        try { session = beginDisplayRef.current?.(); }
        catch (reason) { providerError = reason instanceof Error ? reason.message : String(reason); }
        displaySessionRef.current = session;
        const complete = session?.apply(next) ?? false;
        const appliedValueCount = session?.appliedValueCount?.() ?? (complete ? next.values.length : 0);
        setDisplayLinked(complete);
        setDisplayValueCount(appliedValueCount);
        agentDisplayLinkedRef.current = appliedValueCount > 0;
        snapshotRef.current = next;
        setSnapshot(next);
        setTimelineId(next.timelineId ?? '');
        setTimeInput(replayDateTimeInput(next.currentNs));
        setNotice(providerError || (complete ? '' : session
          ? '当前遥测协议未能匹配全部回放变量，下方显示完整录制快照。'
          : '当前没有可连接的遥测显示，下方显示完整录制快照。'));
        setLoading(false);
        if (agentOpen) {
          if (!session || appliedValueCount === 0) throw new Error(providerError || '回放数据没有匹配到可显示的实时遥测项。');
          await waitForHistoryReplayRender(queryId, next.replayId, next.currentNs,
            next.values.map(value => String(value.telemetryId ?? '')).filter(Boolean), abort.signal, true);
          await finishAgentCommand(agentOpen, 'completed', {
            queryId, replayId: next.replayId, currentNs: next.currentNs, uiReady: true, displayLinked: appliedValueCount > 0,
          });
        }
      } catch (reason) {
        if (disposed || abort.signal.aborted) return;
        const message = reason instanceof Error ? reason.message : String(reason);
        setError(message);
        setLoading(false);
        if (agentOpen) {
          const outcome = await exitReplay();
          await finishAgentCommand(agentOpen, 'failed', {
            queryId, ...(outcome.replayId ? { replayId: outcome.replayId } : {}), uiReady: false, displayLinked: false,
          }, outcome.error ? `${message}；${outcome.error}` : message);
        }
      }
    };
    void open();

    return () => {
      disposed = true;
      openAbortRef.current?.abort();
      void releaseReplay();
    };
  }, [queryId]);

  useEffect(() => {
    // The replay dock stays mounted when the operator goes back to the model
    // chat. On that page the telemetry pane no longer supplies layout bounds.
    let workspace: HTMLElement | null = null;
    let agent: HTMLElement | null = null;
    let composer: HTMLElement | null = null;
    const measureWorkspace = () => {
      const pane = workspace?.getBoundingClientRect();
      const chat = agent?.getBoundingClientRect();
      const left = pane && pane.width >= 240 ? pane.left : window.innerWidth <= 640 ? 0 : 56;
      let right = pane && pane.width >= 240 ? pane.right : window.innerWidth;
      if (chat && chat.width > 0 && chat.height > 0 && chat.left > left) right = Math.min(right, chat.left);
      const width = Math.max(0, right - left);
      // The standalone DSH conversation has no .vt-agent side pane. Leave its
      // visible input and send button accessible while the replay stays paused.
      const seat = composer?.getBoundingClientRect();
      const bottom = seat && seat.width > 0 && seat.height > 0 && seat.top > 0 && seat.top < window.innerHeight
        && seat.right > left && seat.left < right ? Math.ceil(window.innerHeight - seat.top) : undefined;
      setDockBounds(current => current.left === left && current.width === width && current.bottom === bottom
        ? current : { left, width, bottom });
    };
    const resizeObserver = new ResizeObserver(measureWorkspace);
    const attachWorkspace = () => {
      const nextWorkspace = document.querySelector<HTMLElement>('.vtm-shell');
      const nextAgent = Array.from(document.querySelectorAll<HTMLElement>('.vt-agent'))
        .find(element => element.getBoundingClientRect().width > 0) ?? null;
      const nextComposer = Array.from(document.querySelectorAll<HTMLElement>('[data-composer-seat]'))
        .find(element => visibleElement(element)) ?? null;
      if (nextWorkspace !== workspace || nextAgent !== agent || nextComposer !== composer) {
        resizeObserver.disconnect();
        workspace = nextWorkspace;
        agent = nextAgent;
        composer = nextComposer;
        if (workspace) resizeObserver.observe(workspace);
        if (agent) resizeObserver.observe(agent);
        if (composer) resizeObserver.observe(composer);
      }
      measureWorkspace();
    };
    const mutationObserver = new MutationObserver(attachWorkspace);
    mutationObserver.observe(document.body, { childList: true, subtree: true });
    attachWorkspace();
    window.addEventListener('resize', measureWorkspace);
    window.addEventListener('scroll', measureWorkspace, true);
    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener('resize', measureWorkspace);
      window.removeEventListener('scroll', measureWorkspace, true);
    };
  }, []);

  const pause = () => {
    playingRef.current = false;
    setPlaying(false);
    if (playbackTimerRef.current !== undefined) window.clearTimeout(playbackTimerRef.current);
    playbackTimerRef.current = undefined;
  };

  const updateSnapshot = (result: HistoryResult, fallback: HistoryReplaySnapshot) => {
    const parsed = historyReplaySnapshot(result, fallback.replayId);
    const next: HistoryReplaySnapshot = {
      ...fallback,
      ...parsed,
      fromNs: parsed.fromNs || fallback.fromNs,
      toNs: parsed.toNs || fallback.toNs,
      currentNs: parsed.currentNs || fallback.currentNs,
      timelineId: parsed.timelineId || timelineId || fallback.timelineId,
      timelines: parsed.timelines.length ? parsed.timelines : fallback.timelines,
    };
    const session = displaySessionRef.current;
    const complete = session?.apply(next) ?? false;
    const appliedValueCount = session?.appliedValueCount?.() ?? (complete ? next.values.length : 0);
    setDisplayLinked(complete);
    setDisplayValueCount(appliedValueCount);
    agentDisplayLinkedRef.current = appliedValueCount > 0;
    snapshotRef.current = next;
    setSnapshot(next);
    setTimelineId(next.timelineId ?? '');
    setTimeInput(replayDateTimeInput(next.currentNs));
    setSliderPreview(undefined);
    setNotice(complete ? '' : session
      ? '当前遥测协议未能匹配全部回放变量，下方显示完整录制快照。'
      : '当前没有可连接的遥测显示，下方显示完整录制快照。');
    return next;
  };

  const seek = async (targetNs: string, mode: 'forward' | 'backward' | 'jump', nextTimeline = timelineId, agentRequestId?: string) => {
    const current = snapshotRef.current;
    if (!current || !replayIdRef.current || !/^-?\d+$/.test(targetNs)) return false;
    const range = replayRange(current, nextTimeline);
    if (!range) return false;
    const lower = BigInt(range.fromNs), upper = BigInt(range.toNs);
    const value = BigInt(targetNs);
    const clamped = (value < lower ? lower : value > upper ? upper : value).toString();
    if (mode === 'jump' || !playingRef.current) pause();
    prepareAbortRef.current?.abort();
    seekAbortRef.current?.abort();
    const abort = new AbortController();
    seekAbortRef.current = abort;
    setBusy(true);
    setError('');
    try {
      const result = await requestRef.current('query.replay.seek', {
        queryId,
        replayId: replayIdRef.current,
        timelineId: nextTimeline,
        targetNs: clamped,
        mode,
        ...(agentRequestId ? { agentRequestId } : {}),
      }, abort.signal);
      if (abort.signal.aborted || seekAbortRef.current !== abort) return false;
      if (result.status !== 'OK') throw new Error(result.message ?? '历史回放定位失败。');
      updateSnapshot(result, { ...current, timelineId: nextTimeline });
      seekErrorRef.current = '';
      return true;
    } catch (reason) {
      if (!abort.signal.aborted) {
        seekErrorRef.current = reason instanceof Error ? reason.message : String(reason);
        setError(seekErrorRef.current);
      }
      return false;
    } finally {
      if (seekAbortRef.current === abort) {
        seekAbortRef.current = undefined;
        setBusy(false);
      }
    }
  };

  useEffect(() => {
    const agentCommand = command;
    if (!agentCommand || agentCommand.requestId === handledCommandRef.current) return;
    handledCommandRef.current = agentCommand.requestId;
    if (agentCommand.command === 'open') {
      void finishAgentCommand(agentCommand, 'failed', {
        queryId, uiReady: false, displayLinked: false,
      }, '回放 dock 已打开，不能为同一窗口重复创建 Native 回放句柄。');
      return;
    }
    if (agentCommand.queryId !== queryId) {
      void finishAgentCommand(agentCommand, 'failed', {
        queryId, ...(snapshotRef.current ? { replayId: snapshotRef.current.replayId } : {}), uiReady: false,
        displayLinked: agentDisplayLinkedRef.current,
      }, 'Agent 回放命令与当前冻结查询不匹配。');
      return;
    }
    if (agentCommand.replayId && agentCommand.replayId !== replayIdRef.current) {
      void finishAgentCommand(agentCommand, 'failed', {
        queryId, ...(snapshotRef.current ? { replayId: snapshotRef.current.replayId } : {}), uiReady: false,
        displayLinked: agentDisplayLinkedRef.current,
      }, 'Agent 回放命令引用的 replayId 与当前 dock 不匹配。');
      return;
    }
    if (agentCommand.command === 'seek') {
      const targetNs = String(agentCommand.targetNs ?? '');
      const mode = agentCommand.mode ?? 'jump';
      if (!/^-?\d+$/.test(targetNs)) {
        void finishAgentCommand(agentCommand, 'failed', {
          queryId, replayId: replayIdRef.current, currentNs: snapshotRef.current?.currentNs ?? '',
          uiReady: false, displayLinked: agentDisplayLinkedRef.current,
        }, 'Agent 回放定位缺少有效的目标纳秒时间。');
        return;
      }
      void (async () => {
        const moved = await seek(targetNs, mode, agentCommand.timelineId ?? timelineId, agentCommand.requestId);
        const current = snapshotRef.current;
        if (!moved || !current) {
          await finishAgentCommand(agentCommand, 'failed', {
            queryId, replayId: replayIdRef.current, currentNs: current?.currentNs ?? '',
            uiReady: false, displayLinked: agentDisplayLinkedRef.current,
          }, seekErrorRef.current || '历史回放定位没有完成。');
          return;
        }
        const displayLinkedNow = agentDisplayLinkedRef.current;
        try {
          await waitForHistoryReplayRender(queryId, current.replayId, current.currentNs,
            current.values.map(value => String(value.telemetryId ?? '')).filter(Boolean),
            new AbortController().signal, displayLinkedNow);
          await finishAgentCommand(agentCommand, 'completed', {
            queryId, replayId: current.replayId, currentNs: current.currentNs,
            uiReady: true, displayLinked: displayLinkedNow,
            displayMode: displayLinkedNow ? 'telemetry' : 'snapshot-only',
          });
        } catch (reason) {
          await finishAgentCommand(agentCommand, 'failed', {
            queryId, replayId: current.replayId, currentNs: current.currentNs,
            uiReady: false, displayLinked: displayLinkedNow,
            displayMode: displayLinkedNow ? 'telemetry' : 'snapshot-only',
          }, reason instanceof Error ? reason.message : String(reason));
        }
      })();
      return;
    }

    void (async () => {
      const outcome = await exitReplay(agentCommand);
      let message = outcome.error ?? '';
      if (outcome.restore?.liveRestored !== true) message ||= outcome.restore?.reason ?? '退出回放后没有确认实时当前值或无数据状态。';
      try { await waitForHistoryReplayClose(queryId, new AbortController().signal); }
      catch (reason) { message ||= reason instanceof Error ? reason.message : String(reason); }
      await finishAgentCommand(agentCommand, message ? 'failed' : 'completed', {
        queryId, replayId: outcome.replayId, uiReady: !message,
        displayLinked: agentDisplayLinkedRef.current,
        liveRestored: outcome.restore?.liveRestored === true,
        refreshedReferences: outcome.restore?.refreshedReferences ?? 0,
        dataReferences: outcome.restore?.dataReferences ?? 0,
        noDataReferences: outcome.restore?.noDataReferences ?? 0,
      }, message || undefined);
    })();
  }, [command?.requestId, queryId]);

  const activeRange = snapshot ? replayRange(snapshot, timelineId) : undefined;
  const stepDelta = replayStepNs(stepSeconds);
  const canStep = (direction: -1 | 1, current: HistoryReplaySnapshot | undefined) => {
    const range = current && replayRange(current, timelineId);
    if (!current || !range || stepDelta === undefined || loading || busy || preparingInterval) return false;
    const target = BigInt(current.currentNs) + BigInt(direction) * stepDelta;
    return target >= BigInt(range.fromNs) && target <= BigInt(range.toNs);
  };
  const sliderValue = sliderPreview ?? (snapshot ? Math.round(replayFraction(snapshot, timelineId) * 1_000_000) : 0);
  const previewNs = snapshot && sliderPreview !== undefined
    ? replayTimeAt(snapshot, sliderPreview / 1_000_000, timelineId) : undefined;

  const step = (direction: -1 | 1) => {
    const current = snapshotRef.current;
    if (!current || stepDelta === undefined || !canStep(direction, current)) return;
    pause();
    const target = BigInt(current.currentNs) + BigInt(direction) * stepDelta;
    void seek(target.toString(), direction < 0 ? 'backward' : 'forward');
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement
          || target instanceof HTMLTextAreaElement) return;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        step(-1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        step(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [stepSeconds, snapshot, timelineId, loading, busy, preparingInterval]);

  const stop = () => {
    pause();
    if (activeRange) void seek(activeRange.fromNs, 'jump');
  };

  const play = () => {
    if (!snapshot || !activeRange || busy) return;
    if (BigInt(snapshot.currentNs) >= BigInt(activeRange.toNs)) {
      void seek(activeRange.fromNs, 'jump').then(success => { if (success) startPlayback(); });
      return;
    }
    startPlayback();
  };

  function startPlayback() {
    if (!snapshotRef.current) return;
    playingRef.current = true;
    setPlaying(true);
    const tick = async () => {
      if (!playingRef.current) return;
      if (seekAbortRef.current) {
        playbackTimerRef.current = window.setTimeout(tick, 80);
        return;
      }
      const current = snapshotRef.current;
      const range = current && replayRange(current, current.timelineId);
      if (!current || !range) { pause(); return; }
      const target = BigInt(current.currentNs)
        + BigInt(Math.max(1, Math.round(100_000_000 * speedRef.current)));
      if (target >= BigInt(range.toNs)) {
        pause();
        void seek(range.toNs, 'forward', current.timelineId);
        return;
      }
      const moved = await seek(target.toString(), 'forward', current.timelineId);
      if (!moved) { pause(); return; }
      if (playingRef.current) playbackTimerRef.current = window.setTimeout(tick, 100);
    };
    playbackTimerRef.current = window.setTimeout(tick, 100);
  }

  const commitSlider = () => {
    if (!snapshot || sliderPreview === undefined) return;
    const target = replayTimeAt(snapshot, sliderPreview / 1_000_000, timelineId);
    if (target) void seek(target, 'jump');
  };

  const chooseTimeline = (nextTimeline: string) => {
    setTimelineId(nextTimeline);
    const range = snapshot && replayRange(snapshot, nextTimeline);
    if (range) void seek(range.fromNs, 'jump', nextTimeline);
  };

  const seekInput = () => {
    try {
      const target = replayNsFromDateTimeInput(timeInput);
      void seek(target, 'jump');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };
  const prepareInterval = async () => {
    if (prepareAbortRef.current) { prepareAbortRef.current.abort(); return; }
    if (!replayIdRef.current || busy || loading) return;
    pause();
    const request = new AbortController();
    prepareAbortRef.current = request;
    setPreparingInterval(true);
    setError('');
    try {
      const result = await requestRef.current('query.replay.prepare', { queryId, replayId: replayIdRef.current }, request.signal);
      if (!request.signal.aborted && result.status !== 'OK') throw new Error(result.message ?? '准备回放区间失败。');
      if (!request.signal.aborted) setIntervalReady(result.intervalReady === true);
    } catch (cause) {
      if (!request.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      prepareAbortRef.current = undefined;
      setPreparingInterval(false);
    }
  };

  const labelNs = previewNs ?? snapshot?.currentNs ?? '';
  const shownGaps = snapshot?.gaps?.length ?? 0;
  const provenance = snapshot?.provenance ?? {};
  const diagnostics = snapshot?.diagnostics ?? {};
  return <section className="vh-replay-dock" role="region" aria-label="历史回放控制"
    data-testid="history-replay-dock" data-query-id={queryId} data-replay-id={snapshot?.replayId ?? ''}
    data-time-ns={snapshot?.currentNs ?? ''} data-agent-request-id={command?.requestId ?? ''}
    data-display-value-count={displayValueCount} aria-busy={loading || busy}
    style={{ left: dockBounds.left, width: dockBounds.width, bottom: dockBounds.bottom }}>
    {snapshot && !displayLinked && <section className="vh-replay-snapshot" aria-label="回放遥测快照">
      <strong>完整录制快照 · {snapshot.values.length} 项遥测</strong>
      {notice && <p className="vh-replay-notice" role="status">{notice}</p>}
      <div className="vh-replay-snapshot-scroll">
        <table><thead><tr>
          <th>遥测 ID</th><th>协议来源</th><th>分包</th><th>名称</th><th>接收时间</th><th>工程值</th><th>原始值</th><th>质量</th>
        </tr></thead><tbody>{snapshot.values.map((value, index) => <tr key={JSON.stringify([
          value.telemetryId, value.referenceSourceId, value.packetId, value.variableId, index,
        ])}>
          <td>{value.telemetryId || value.variableId}</td>
          <td>{value.referenceSourceId || '—'}</td>
          <td>{value.packetId || '—'}</td>
          <td>{value.name || '—'}{value.unit ? ` · ${value.unit}` : ''}</td>
          <td>{value.timeNs || snapshot.timeNs}</td>
          <td>{value.hasData ? value.displayValue ?? value.engineeringValue ?? '—' : '—'}</td>
          <td>{value.hasData ? value.rawValue ?? '—' : '—'}</td>
          <td>{value.quality || 'NO_DATA'}{value.stale ? ' · 过期' : ''}</td>
        </tr>)}</tbody></table>
      </div>
    </section>}
    <div className="vh-replay-toolbar">
      <strong>回放</strong>
      <button className="vh-btn" disabled={loading || (busy && !playing) || preparingInterval || !snapshot} onClick={playing ? pause : play}
        aria-label={playing ? '暂停' : '播放'} title="播放 / 暂停">{playing ? 'Ⅱ' : '▶'}</button>
      <button className="vh-btn" disabled={loading || preparingInterval || !activeRange} onClick={stop} aria-label="停止" title="停止并返回范围起点">■</button>
      <button className="vh-btn" disabled={!canStep(-1, snapshot)} onClick={() => step(-1)}>后退</button>
      <label>步长/s<input className="vh-replay-step" list={stepChoicesId} inputMode="decimal" value={stepSeconds}
        aria-invalid={stepDelta === undefined} title="步长支持毫秒精度；Alt+← / Alt+→"
        onChange={event => setStepSeconds(event.target.value)}/></label>
      <datalist id={stepChoicesId}>{['0.1', '0.5', '1', '2', '5', '10', '30', '60'].map(value => <option key={value} value={value}/>)}</datalist>
      <button className="vh-btn" disabled={!canStep(1, snapshot)} onClick={() => step(1)}>前进</button>
      <label>速度<select value={speed} onChange={event => setSpeed(Number(event.target.value))}>
        {[0.25, 0.5, 1, 2, 4, 8, 16].map(value => <option key={value} value={value}>{value}×</option>)}
      </select></label>
      {snapshot?.timelines.length ? <label>时间线<select disabled={preparingInterval} value={timelineId} onChange={event => chooseTimeline(event.target.value)}>
        {snapshot.timelines.map(timeline => <option key={timeline.id} value={timeline.id}>{timeline.label}</option>)}
      </select></label> : null}
      <label className="vh-replay-seek-label">定位<input type="datetime-local" step="0.001" value={timeInput}
        disabled={loading || preparingInterval || !snapshot}
        onChange={event => setTimeInput(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') seekInput(); }}/></label>
      <button className="vh-btn" disabled={loading || busy || preparingInterval || !snapshot} onClick={seekInput}>定位</button>
      <button className="vh-btn" disabled={loading || busy || !activeRange || intervalReady} onClick={() => void prepareInterval()}>
        {preparingInterval ? '取消准备' : intervalReady ? '全区间已准备' : '准备全区间'}
      </button>
      <span className="vh-replay-current">{snapshot ? replayTimeLabel(labelNs) : '正在准备回放…'}</span>
      <span className="vh-flex"/>
      {shownGaps > 0 && <span className="vh-replay-gap">断档 {shownGaps}</span>}
      <button className="vh-btn" onClick={() => { void exitReplay(); }}>退出回放</button>
    </div>
    <div className="vh-replay-slider">
      <span>{activeRange ? replayTimeLabel(activeRange.fromNs) : '—'}</span>
      <input type="range" min={0} max={1_000_000} step={1} value={sliderValue} disabled={loading || preparingInterval || !activeRange}
        aria-label="回放时间位置"
        onPointerDown={pause}
        onChange={event => setSliderPreview(Number(event.target.value))}
        onPointerUp={commitSlider} onPointerCancel={() => setSliderPreview(undefined)} onKeyUp={commitSlider}/>
      <span>{activeRange ? replayTimeLabel(activeRange.toNs) : '—'}</span>
    </div>
    <div className="vh-replay-footer" aria-live="polite">
      <span>{loading ? '正在恢复回放起点…' : busy ? '正在定位…' : displayLinked ? '遥测显示已同步' : '显示完整录制快照'}</span>
      {stepDelta === undefined && <span className="vh-error">步长无效</span>}
      {error && <span className="vh-error" role="alert">{error}</span>}
      <span className="vh-flex"/>
      <button className="vh-btn" onClick={() => { setDiagnosticsMessage(''); setDiagnosticsOpen(true); }}>诊断…</button>
    </div>
    {diagnosticsOpen && <HistoryDialog title="回放诊断" onClose={() => setDiagnosticsOpen(false)}>
      <header><strong>回放诊断</strong></header>
      <div className="vh-dialog-body">
        {notice && <p className="vh-info">{notice}</p>}
        <pre>{JSON.stringify({ queryId, replayId: snapshot?.replayId, gaps: snapshot?.gaps, provenance, diagnostics }, null, 2)}</pre>
        {diagnosticsMessage && <p role="status">{diagnosticsMessage}</p>}
      </div>
      <footer>
        <button className="vh-btn" onClick={() => void navigator.clipboard.writeText(JSON.stringify({
          queryId, replayId: snapshot?.replayId, gaps: snapshot?.gaps, provenance, diagnostics,
        }, null, 2)).then(() => setDiagnosticsMessage('已复制。'), () => setDiagnosticsMessage('无法访问系统剪贴板。'))}>复制全部</button>
        <button className="vh-btn" onClick={() => downloadHistoryDiagnostics('replay-diagnostics.json', {
          queryId, replayId: snapshot?.replayId, gaps: snapshot?.gaps, provenance, diagnostics,
        })}>导出 JSON…</button>
        <button className="vh-btn" onClick={() => setDiagnosticsOpen(false)}>关闭</button>
      </footer>
    </HistoryDialog>}
    <style>{`
      .vh-replay-dock{--vh-bg:var(--tm-bg,#fff);--vh-text:var(--tm-text,#182230);--vh-line:var(--tm-border,#d5dce8);--vh-muted:var(--tm-muted,#5d6b7e);--vh-accent:var(--tm-accent,#3979d6);position:fixed;z-index:10000;bottom:24px;box-sizing:border-box;display:grid;gap:4px;padding:7px 10px 6px;border:1px solid var(--vh-line);border-radius:8px 8px 0 0;background:var(--vh-bg);box-shadow:0 -5px 22px rgba(11,20,36,.14);color:var(--vh-text);font-size:12px}
      .vh-replay-toolbar,.vh-replay-slider,.vh-replay-footer{display:flex;align-items:center;gap:6px;min-width:0}
      .vh-replay-toolbar{flex-wrap:wrap}.vh-replay-toolbar>strong{margin-right:3px}.vh-replay-toolbar .vh-btn{min-height:29px;padding:3px 8px;white-space:nowrap}
      .vh-replay-toolbar .vh-replay-step{width:64px}
      .vh-replay-toolbar label{display:flex;align-items:center;gap:4px;white-space:nowrap;color:var(--vh-muted,#5d6b7e);font-size:11px}
      .vh-replay-toolbar select,.vh-replay-toolbar input{height:29px;min-height:29px;max-width:150px;padding:3px 5px;border:1px solid var(--vh-border,#d5dce8);border-radius:5px;background:var(--vh-surface,#fff);color:var(--vh-text,#182230);font:inherit}
      .vh-replay-toolbar .vh-replay-seek-label input{width:184px}.vh-replay-current{white-space:nowrap;color:var(--vh-muted,#5d6b7e);font-variant-numeric:tabular-nums}.vh-replay-gap{white-space:nowrap;color:var(--vh-warning,#9a6200)}
      .vh-replay-slider span{min-width:168px;color:var(--vh-muted,#5d6b7e);font-size:10px;font-variant-numeric:tabular-nums}.vh-replay-slider span:last-child{text-align:right}.vh-replay-slider input{flex:1;min-width:80px;accent-color:var(--vh-accent,#3979d6)}
      .vh-replay-footer{min-height:22px;color:var(--vh-muted,#5d6b7e);font-size:11px}.vh-replay-footer .vh-error{margin:0}.vh-replay-dock dialog pre{white-space:pre-wrap;overflow-wrap:anywhere;font:11px/1.4 ui-monospace,Consolas,monospace}
      .vh-replay-snapshot{border-bottom:1px solid var(--vh-border,#d5dce8);padding-bottom:5px}.vh-replay-snapshot>strong{display:block;margin:0 0 4px}.vh-replay-notice{margin:3px 0;color:var(--vh-muted,#5d6b7e)}.vh-replay-snapshot-scroll{max-height:168px;overflow:auto}.vh-replay-snapshot table{width:100%;border-collapse:collapse;font-size:11px;font-variant-numeric:tabular-nums}.vh-replay-snapshot th,.vh-replay-snapshot td{padding:3px 6px;border-bottom:1px solid var(--vh-border,#d5dce8);text-align:left;white-space:nowrap}.vh-replay-snapshot th{position:sticky;top:0;background:var(--vh-surface,#fff)}
      @media(max-width:1050px){.vh-replay-toolbar{flex-wrap:wrap}.vh-replay-current{margin-left:auto}.vh-replay-slider span{min-width:80px;font-size:9px}}
      @media(max-width:640px){.vh-replay-dock{bottom:18px}.vh-replay-toolbar{gap:4px}.vh-replay-toolbar .vh-replay-seek-label input{width:140px}.vh-replay-slider span{min-width:0;max-width:30vw;overflow:hidden;text-overflow:ellipsis}}
    `}</style>
  </section>;
}
