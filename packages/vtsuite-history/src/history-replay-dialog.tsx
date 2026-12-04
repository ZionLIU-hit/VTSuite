import React, { useEffect, useRef, useState } from 'react';
import type { HistoryReplayDisplaySession } from '../../vtsuite-library-ui/src/workbench.js';
import type { HistoryCall, HistoryResult } from './remote.js';
import {
  historyReplaySnapshot,
  replayDateTimeInput,
  replayFraction,
  replayNsFromDateTimeInput,
  replayRange,
  replayTimeAt,
  replayTimeLabel,
  type HistoryReplaySnapshot,
} from './history-replay.js';

export interface HistoryReplayDialogProps {
  queryId: string;
  request: HistoryCall;
  beginDisplay?: () => HistoryReplayDisplaySession | undefined;
  onClose(): void;
}

export function HistoryReplayDialog({ queryId, request, beginDisplay, onClose }: HistoryReplayDialogProps) {
  const requestRef = useRef(request);
  const beginDisplayRef = useRef(beginDisplay);
  requestRef.current = request;
  beginDisplayRef.current = beginDisplay;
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
  const [timeInput, setTimeInput] = useState('');
  const [sliderPreview, setSliderPreview] = useState<number>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [displayLinked, setDisplayLinked] = useState(false);
  const [dockBounds, setDockBounds] = useState(() => ({
    left: 56, width: Math.max(320, (typeof window === 'undefined' ? 1024 : window.innerWidth) - 56),
  }));
  const replayIdRef = useRef('');
  const displaySessionRef = useRef<HistoryReplayDisplaySession>();
  const openAbortRef = useRef<AbortController>();
  const seekAbortRef = useRef<AbortController>();
  const playbackTimerRef = useRef<number>();
  const playingRef = useRef(false);

  useEffect(() => {
    let disposed = false;
    const abort = new AbortController();
    openAbortRef.current = abort;
    setLoading(true);
    setError('');
    void requestRef.current('query.replay.open', { queryId }, abort.signal).then(result => {
      if (result.status !== 'OK') throw new Error(result.message ?? '无法打开历史回放。');
      const next = historyReplaySnapshot(result);
      if (!next.replayId) throw new Error('历史回放没有返回会话标识。');
      replayIdRef.current = next.replayId;
      if (disposed) {
        void requestRef.current('query.replay.close', { replayId: next.replayId }).catch(() => {});
        return;
      }
      let session: HistoryReplayDisplaySession | undefined;
      let providerError = '';
      try { session = beginDisplayRef.current?.(); }
      catch (reason) { providerError = reason instanceof Error ? reason.message : String(reason); }
      displaySessionRef.current = session;
      const complete = session?.apply(next) ?? false;
      setDisplayLinked(complete);
      snapshotRef.current = next;
      setSnapshot(next);
      setTimelineId(next.timelineId ?? '');
      setTimeInput(replayDateTimeInput(next.currentNs));
      setNotice(providerError || (complete ? '' : session
        ? '当前遥测协议未能匹配全部回放变量，下方显示完整录制快照。'
        : '当前没有可连接的遥测显示，下方显示完整录制快照。'));
      setLoading(false);
    }).catch(reason => {
      if (disposed || abort.signal.aborted) return;
      setError(reason instanceof Error ? reason.message : String(reason));
      setLoading(false);
    });

    return () => {
      disposed = true;
      openAbortRef.current?.abort();
      seekAbortRef.current?.abort();
      playingRef.current = false;
      if (playbackTimerRef.current !== undefined) window.clearTimeout(playbackTimerRef.current);
      displaySessionRef.current?.restore();
      displaySessionRef.current = undefined;
      const replayId = replayIdRef.current;
      replayIdRef.current = '';
      if (replayId) void requestRef.current('query.replay.close', { replayId }).catch(() => {});
    };
  }, [queryId]);

  useEffect(() => {
    const measureWorkspace = () => {
      const workspace = document.querySelector<HTMLElement>('.vtm-shell');
      const bounds = workspace?.getBoundingClientRect();
      if (!bounds || bounds.width < 240) return;
      setDockBounds(current => current.left === bounds.left && current.width === bounds.width
        ? current : { left: bounds.left, width: bounds.width });
    };
    let observedWorkspace: HTMLElement | undefined;
    const resizeObserver = new ResizeObserver(measureWorkspace);
    const attachWorkspace = () => {
      const workspace = document.querySelector<HTMLElement>('.vtm-shell');
      if (workspace && workspace !== observedWorkspace) {
        if (observedWorkspace) resizeObserver.unobserve(observedWorkspace);
        observedWorkspace = workspace;
        resizeObserver.observe(workspace);
      }
      measureWorkspace();
    };
    const mutationObserver = new MutationObserver(attachWorkspace);
    mutationObserver.observe(document.body, { childList: true, subtree: true });
    attachWorkspace();
    window.addEventListener('resize', measureWorkspace);
    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener('resize', measureWorkspace);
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
    setDisplayLinked(complete);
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

  const seek = async (targetNs: string, mode: 'forward' | 'backward' | 'jump', nextTimeline = timelineId) => {
    const current = snapshotRef.current;
    if (!current || !replayIdRef.current || !/^-?\d+$/.test(targetNs)) return false;
    const range = replayRange(current, nextTimeline);
    if (!range) return false;
    const lower = BigInt(range.fromNs), upper = BigInt(range.toNs);
    const value = BigInt(targetNs);
    const clamped = (value < lower ? lower : value > upper ? upper : value).toString();
    if (mode === 'jump' || !playingRef.current) pause();
    seekAbortRef.current?.abort();
    const abort = new AbortController();
    seekAbortRef.current = abort;
    setBusy(true);
    setError('');
    try {
      const result = await requestRef.current('query.replay.seek', {
        replayId: replayIdRef.current,
        timelineId: nextTimeline,
        targetNs: clamped,
        mode,
      }, abort.signal);
      if (abort.signal.aborted || seekAbortRef.current !== abort) return false;
      if (result.status !== 'OK') throw new Error(result.message ?? '历史回放定位失败。');
      updateSnapshot(result, { ...current, timelineId: nextTimeline });
      return true;
    } catch (reason) {
      if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
      return false;
    } finally {
      if (seekAbortRef.current === abort) {
        seekAbortRef.current = undefined;
        setBusy(false);
      }
    }
  };

  const activeRange = snapshot ? replayRange(snapshot, timelineId) : undefined;
  const sliderValue = sliderPreview ?? (snapshot ? Math.round(replayFraction(snapshot, timelineId) * 1_000_000) : 0);
  const previewNs = snapshot && sliderPreview !== undefined
    ? replayTimeAt(snapshot, sliderPreview / 1_000_000, timelineId) : undefined;

  const step = (direction: -1 | 1) => {
    const current = snapshotRef.current;
    if (!current) return;
    const seconds = Number(stepSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      setError('请输入大于零的步长秒数。');
      return;
    }
    const delta = BigInt(Math.round(seconds * 1_000_000_000));
    const target = BigInt(current.currentNs) + BigInt(direction) * delta;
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
  }, [stepSeconds, snapshot, timelineId]);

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

  const labelNs = previewNs ?? snapshot?.currentNs ?? '';
  const shownGaps = snapshot?.gaps?.length ?? 0;
  const provenance = snapshot?.provenance ?? {};
  const diagnostics = snapshot?.diagnostics ?? {};
  return <section className="vh-replay-dock" role="region" aria-label="历史回放控制"
    style={{ left: dockBounds.left, width: dockBounds.width }}>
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
      <button className="vh-btn primary" disabled={loading || busy || !snapshot} onClick={playing ? pause : play}
        title="播放 / 暂停">{playing ? 'Ⅱ' : '▶'}</button>
      <button className="vh-btn" disabled={loading || !activeRange} onClick={stop} title="停止并返回范围起点">■</button>
      <button className="vh-btn" disabled={loading || busy || !snapshot} onClick={() => step(-1)}>后退</button>
      <label>步长/s<select value={stepSeconds} onChange={event => setStepSeconds(event.target.value)}>
        {['0.1', '0.5', '1', '2', '5', '10', '30', '60'].map(value => <option key={value} value={value}>{value}</option>)}
      </select></label>
      <button className="vh-btn" disabled={loading || busy || !snapshot} onClick={() => step(1)}>前进</button>
      <label>速度<select value={speed} onChange={event => setSpeed(Number(event.target.value))}>
        {[0.25, 0.5, 1, 2, 4, 8, 16].map(value => <option key={value} value={value}>{value}×</option>)}
      </select></label>
      {snapshot?.timelines.length ? <label>时间线<select value={timelineId} onChange={event => chooseTimeline(event.target.value)}>
        {snapshot.timelines.map(timeline => <option key={timeline.id} value={timeline.id}>{timeline.label}</option>)}
      </select></label> : null}
      <label className="vh-replay-seek-label">定位<input type="datetime-local" step="0.001" value={timeInput}
        disabled={loading || !snapshot}
        onChange={event => setTimeInput(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') seekInput(); }}/></label>
      <button className="vh-btn" disabled={loading || busy || !snapshot} onClick={seekInput}>定位</button>
      <span className="vh-replay-current">{snapshot ? replayTimeLabel(labelNs) : '正在准备回放…'}</span>
      <span className="vh-flex"/>
      {shownGaps > 0 && <span className="vh-replay-gap">断档 {shownGaps}</span>}
      <button className="vh-btn" disabled={!snapshot} onClick={onClose}>退出回放</button>
    </div>
    <div className="vh-replay-slider">
      <span>{activeRange ? replayTimeLabel(activeRange.fromNs) : '—'}</span>
      <input type="range" min={0} max={1_000_000} step={1} value={sliderValue} disabled={loading || !activeRange}
        aria-label="回放时间位置"
        onChange={event => setSliderPreview(Number(event.target.value))}
        onPointerUp={commitSlider} onKeyUp={commitSlider}/>
      <span>{activeRange ? replayTimeLabel(activeRange.toNs) : '—'}</span>
    </div>
    <div className="vh-replay-footer" aria-live="polite">
      <span>{loading ? '正在恢复回放起点…' : busy ? '正在定位…' : displayLinked ? '遥测显示已同步' : '显示完整录制快照'}</span>
      {error && <span className="vh-error" role="alert">{error}</span>}
      <span className="vh-flex"/>
      <details className="vh-replay-diagnostics">
        <summary>诊断</summary>
        <div className="vh-replay-diagnostic-content">
          {notice && <p className="vh-info">{notice}</p>}
          {shownGaps > 0 && <section><strong>数据间断</strong><pre>{JSON.stringify(snapshot?.gaps, null, 2)}</pre></section>}
          {Object.keys(provenance).length > 0 && <section><strong>当前样本来源</strong><pre>{JSON.stringify(provenance, null, 2)}</pre></section>}
          {Object.keys(diagnostics).length > 0 && <section><strong>Native 回放诊断</strong><pre>{JSON.stringify(diagnostics, null, 2)}</pre></section>}
        </div>
      </details>
    </div>
    <style>{`
      .vh-replay-dock{position:fixed;z-index:10000;bottom:24px;box-sizing:border-box;display:grid;gap:4px;padding:7px 10px 6px;border:1px solid var(--vh-border,#d5dce8);border-radius:8px 8px 0 0;background:var(--vh-surface,#fff);box-shadow:0 -5px 22px rgba(11,20,36,.14);color:var(--vh-text,#182230);font-size:12px}
      .vh-replay-toolbar,.vh-replay-slider,.vh-replay-footer{display:flex;align-items:center;gap:6px;min-width:0}
      .vh-replay-toolbar{flex-wrap:nowrap}.vh-replay-toolbar>strong{margin-right:3px}.vh-replay-toolbar .vh-btn{min-height:29px;padding:3px 8px;white-space:nowrap}
      .vh-replay-toolbar label{display:flex;align-items:center;gap:4px;white-space:nowrap;color:var(--vh-muted,#5d6b7e);font-size:11px}
      .vh-replay-toolbar select,.vh-replay-toolbar input{height:29px;min-height:29px;max-width:150px;padding:3px 5px;border:1px solid var(--vh-border,#d5dce8);border-radius:5px;background:var(--vh-surface,#fff);color:var(--vh-text,#182230);font:inherit}
      .vh-replay-toolbar .vh-replay-seek-label input{width:184px}.vh-replay-current{white-space:nowrap;color:var(--vh-muted,#5d6b7e);font-variant-numeric:tabular-nums}.vh-replay-gap{white-space:nowrap;color:var(--vh-warning,#9a6200)}
      .vh-replay-slider span{min-width:168px;color:var(--vh-muted,#5d6b7e);font-size:10px;font-variant-numeric:tabular-nums}.vh-replay-slider span:last-child{text-align:right}.vh-replay-slider input{flex:1;min-width:80px;accent-color:var(--vh-accent,#3979d6)}
      .vh-replay-footer{min-height:22px;color:var(--vh-muted,#5d6b7e);font-size:11px}.vh-replay-footer .vh-error{margin:0}.vh-replay-diagnostics{position:relative}.vh-replay-diagnostics>summary{cursor:pointer;white-space:nowrap}.vh-replay-diagnostic-content{position:absolute;right:0;bottom:100%;width:min(540px,calc(100vw - 80px));max-height:340px;overflow:auto;padding:10px;border:1px solid var(--vh-border,#d5dce8);border-radius:7px 7px 0 0;background:var(--vh-surface,#fff);box-shadow:0 -5px 20px rgba(11,20,36,.14)}.vh-replay-diagnostic-content pre{max-height:150px;overflow:auto;white-space:pre-wrap;font:11px/1.4 ui-monospace,Consolas,monospace}
      .vh-replay-snapshot{border-bottom:1px solid var(--vh-border,#d5dce8);padding-bottom:5px}.vh-replay-snapshot>strong{display:block;margin:0 0 4px}.vh-replay-notice{margin:3px 0;color:var(--vh-muted,#5d6b7e)}.vh-replay-snapshot-scroll{max-height:168px;overflow:auto}.vh-replay-snapshot table{width:100%;border-collapse:collapse;font-size:11px;font-variant-numeric:tabular-nums}.vh-replay-snapshot th,.vh-replay-snapshot td{padding:3px 6px;border-bottom:1px solid var(--vh-border,#d5dce8);text-align:left;white-space:nowrap}.vh-replay-snapshot th{position:sticky;top:0;background:var(--vh-surface,#fff)}
      @media(max-width:1050px){.vh-replay-toolbar{flex-wrap:wrap}.vh-replay-current{margin-left:auto}.vh-replay-slider span{min-width:80px;font-size:9px}}
      @media(max-width:640px){.vh-replay-dock{left:0!important;width:100%!important;bottom:18px}.vh-replay-toolbar{gap:4px}.vh-replay-toolbar .vh-replay-seek-label input{width:140px}.vh-replay-slider span{min-width:0;max-width:30vw;overflow:hidden;text-overflow:ellipsis}}
    `}</style>
  </section>;
}
