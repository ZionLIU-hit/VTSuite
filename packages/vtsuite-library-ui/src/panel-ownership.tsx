import React, { useSyncExternalStore } from 'react';
import type { LibraryController } from './client.js';
import { getStandaloneWindow, getWindowId, isDetachablePlugin } from './standalone-window.js';
import type { UiResult } from './remote.js';

export const panelGroup = (panel: string) => panel === 'vtsuite-testing-run' ? 'vtsuite-testing' : panel;
type Detached = { windowId: string; pluginId: string; label: string; ready: boolean; focusRevision?: number;
  focusPluginId?: string; guardReason?: string };
type Guard = () => string | undefined;
type Transfer = () => Promise<void>;

export class PanelOwnership {
  readonly config = getStandaloneWindow();
  readonly clientId = crypto.randomUUID();
  private records: Detached[] = [];
  private revision = -1;
  private snapshot = '';
  private guards = new Map<Guard, string>();
  private transfers = new Map<Transfer, string>();
  private opening = new Set<string>();
  private claimed = false;
  private stopped = false;
  private wasClaimed = false;
  recovery?: () => string;
  checkLease(elapsed: number) {
    if (this.stopped || !this.config || !this.wasClaimed) return;
    if (elapsed >= 25_000) this.stop();
    else if (elapsed >= 9_000) this.suspend();
  }
  get suspended() { return this.wasClaimed && !this.claimed && !this.stopped; }
  acceptsRevision(result: UiResult) {
    return !this.stopped && Number(result.windowRevision ?? 0) >= this.revision;
  }
  backend = '';
  get closed() { return this.stopped; }
  get attached() { return this.records.length > 0; }
  get all() { return this.records; }
  constructor(private update: () => void) {}
  register(panel: string, check: Guard) {
    this.guards.set(check, panelGroup(panel));
    return () => { this.guards.delete(check); };
  }
  before(panel: string, save: Transfer) {
    this.transfers.set(save, panelGroup(panel));
    return () => { this.transfers.delete(save); };
  }
  guard(panel?: string) {
    for (const [check, id] of this.guards) {
      if (panel ? panelGroup(panel) !== id : !this.owner(id)) continue;
      const reason = check();
      if (reason) return reason;
    }
  }
  async prepare(panel: string) {
    const reason = this.guard(panel);
    if (reason) throw new Error(reason);
    for (const [save, id] of this.transfers) if (id === panelGroup(panel)) await save();
    const changed = this.guard(panel);
    if (changed) throw new Error(changed);
  }
  find(panel: string) {
    return this.records.find(r => panelGroup(r.pluginId) === panelGroup(panel));
  }
  owner(panel: string): boolean {
    if (this.stopped || this.opening.has(panelGroup(panel))) return false;
    if (!isDetachablePlugin(panel)) return !this.config;
    const entry = this.find(panel);
    if (!this.config) return !entry && this.revision >= 0;
    return this.claimed && !!entry?.ready && entry.windowId === this.config.windowId &&
      this.backend === this.config.backendInstanceId;
  }
  pending(panel: string) { return this.opening.has(panelGroup(panel)); }
  setPending(panel: string, pending: boolean) {
    if (pending) this.opening.add(panelGroup(panel)); else this.opening.delete(panelGroup(panel));
    this.update();
  }
  accept(result: UiResult, heartbeat = false) {
    if (this.stopped || typeof result.backendInstanceId !== 'string' || !Array.isArray(result.windows)) return;
    const revision = Number(result.windowRevision ?? 0);
    if (this.config && this.config.backendInstanceId !== result.backendInstanceId) { this.stop(); return; }
    if (this.backend && this.backend !== result.backendInstanceId) return;
    if (revision < this.revision) return;
    this.backend = result.backendInstanceId;
    this.revision = revision;
    this.records = result.windows as Detached[];
    if (heartbeat) this.claimed = this.wasClaimed = true;
    const key = JSON.stringify([this.claimed, this.records.map(r => [r.windowId, r.ready, r.focusRevision, r.guardReason])]);
    if (this.snapshot !== key) { this.snapshot = key; this.update(); }
  }
  suspend() {
    if (this.claimed) { this.claimed = false; this.snapshot = ''; this.update(); }
  }
  stop() { this.stopped = true; this.claimed = false; this.update(); }
  context() {
    return { windowId: getWindowId(), clientId: this.clientId, backendInstanceId: this.config?.backendInstanceId || this.backend };
  }
}

/** Gate the panel itself as well as sidebar navigation (hotkeys and programmatic jumps). */
export function ownedPanel<P extends object>(library: LibraryController, id: string, Component: React.ComponentType<P>) {
  return function ExclusivePanel(props: P) {
    const snap = useSyncExternalStore(library.subscribe, library.getSnapshot);
    const config = library.windows.config;
    if (!library.isPanelOwner(id)) {
      const record = library.detachedWindow(id);
      const recovery = library.windows.closed && panelGroup(id) === 'vtsuite-testing' && library.windows.recovery?.();
      return <div className="vt-panel-away">
        <div role="status">{library.windows.closed ? snap.error || '窗口已交还主窗口' : config ? snap.error || '正在连接主窗口…'
          : record?.ready ? <button onClick={() => void library.openPluginWindow(id, record.label)}>定位到独立窗口</button>
          : '正在切换窗口…'}</div>
        {recovery && <label className="vt-panel-recovery">报告草稿（只读，可复制）
          <textarea readOnly rows={10} value={recovery} spellCheck={false}/>
        </label>}
      </div>;
    }
    if (!config) return <Component {...props}/>;
    return <div className="vt-panel-popout">
      <div className="vt-panel-actions">
        {panelGroup(id) === 'vtsuite-testing' && <>
          <button aria-pressed={id === 'vtsuite-testing'} onClick={() => library.showOwnedPanel('vtsuite-testing')}>测试细则</button>
          <button aria-pressed={id === 'vtsuite-testing-run'} onClick={() => library.showOwnedPanel('vtsuite-testing-run')}>运行监视</button>
        </>}
        <span role="status">{snap.error}</span>
        <button onClick={() => void library.returnPanel()}>移回主窗口</button>
      </div>
      <div className="vt-panel-content"><Component {...props}/></div>
    </div>;
  };
}
