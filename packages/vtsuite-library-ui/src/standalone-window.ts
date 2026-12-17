export interface StandaloneWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface StandaloneWindowConfig {
  windowId: string;
  pluginId: string;
  label: string;
  instanceNumber: number;
  modelId?: string;
  backendInstanceId?: string;
  bounds?: StandaloneWindowBounds;
}

export const WINDOW_HASH_PREFIX = '#vtsuite-window=';
const SESSION_STORAGE_KEY = 'vtsuite.standalone.window.v1';

export const DETACHABLE_PLUGIN_IDS = new Set([
  'vtsuite-telemetry',
  'vtsuite-telecommand',
  'vtsuite-monitoring',
  'vtsuite-history',
  'vtsuite-testing',
  'vtsuite-testing-run',
]);

export const DRAG_THRESHOLD_PX = 8;

function decodeBase64UrlUtf8(raw: string): string {
  const padded = raw.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (raw.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function parseStandaloneWindowHash(hash: string): StandaloneWindowConfig | null {
  if (!hash || !hash.startsWith(WINDOW_HASH_PREFIX)) return null;
  const encoded = hash.slice(WINDOW_HASH_PREFIX.length);
  if (!encoded) return null;
  try {
    const parsed = JSON.parse(decodeBase64UrlUtf8(encoded)) as Partial<StandaloneWindowConfig>;
    if (!parsed || typeof parsed.windowId !== 'string' || typeof parsed.pluginId !== 'string') return null;
    const instanceNumber = typeof parsed.instanceNumber === 'number' && Number.isFinite(parsed.instanceNumber)
      ? Math.max(1, Math.floor(parsed.instanceNumber))
      : 1;
    return {
      windowId: parsed.windowId,
      pluginId: parsed.pluginId,
      label: typeof parsed.label === 'string' && parsed.label ? parsed.label : parsed.pluginId,
      instanceNumber,
      modelId: typeof parsed.modelId === 'string' ? parsed.modelId : undefined,
      backendInstanceId: typeof parsed.backendInstanceId === 'string' ? parsed.backendInstanceId : undefined,
      bounds: parsed.bounds && Number.isFinite(parsed.bounds.x) && Number.isFinite(parsed.bounds.y) && Number.isFinite(parsed.bounds.width) && Number.isFinite(parsed.bounds.height)
        ? parsed.bounds : undefined,
    };
  } catch {
    return null;
  }
}

let cachedConfig: StandaloneWindowConfig | null | undefined;

export function resetStandaloneWindowCacheForTest(): void {
  cachedConfig = undefined;
}

/**
 * Resolve standalone window configuration from the current URL hash (and persist
 * it in sessionStorage so F5 reloads keep the same standalone window identity).
 */
export function getStandaloneWindow(): StandaloneWindowConfig | null {
  if (cachedConfig !== undefined) return cachedConfig;
  if (typeof window === 'undefined') {
    cachedConfig = null;
    return null;
  }
  const fromHash = parseStandaloneWindowHash(window.location?.hash ?? '');
  if (fromHash) {
    cachedConfig = fromHash;
    try {
      window.sessionStorage?.setItem(SESSION_STORAGE_KEY, JSON.stringify(fromHash));
    } catch {
      // Ignore storage quota or sandbox restrictions.
    }
    return cachedConfig;
  }
  try {
    const saved = window.sessionStorage?.getItem(SESSION_STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved) as Partial<StandaloneWindowConfig>;
      if (parsed && typeof parsed.windowId === 'string' && typeof parsed.pluginId === 'string') {
        cachedConfig = {
          windowId: parsed.windowId,
          pluginId: parsed.pluginId,
          label: typeof parsed.label === 'string' && parsed.label ? parsed.label : parsed.pluginId,
          instanceNumber: typeof parsed.instanceNumber === 'number' && Number.isFinite(parsed.instanceNumber)
            ? Math.max(1, Math.floor(parsed.instanceNumber))
            : 1,
          modelId: typeof parsed.modelId === 'string' ? parsed.modelId : undefined,
          backendInstanceId: typeof parsed.backendInstanceId === 'string' ? parsed.backendInstanceId : undefined,
          bounds: parsed.bounds,
        };
        return cachedConfig;
      }
    }
  } catch {
    // Ignore storage read errors.
  }
  cachedConfig = null;
  return null;
}

export function isStandaloneWindow(): boolean {
  return getStandaloneWindow() !== null;
}

export function getWindowId(): string {
  return getStandaloneWindow()?.windowId ?? 'main';
}

/**
 * Determine whether a VTSuite UI plugin should mount in the current window.
 * In the main DSH window every plugin mounts as usual.
 * In a standalone plugin window, only the target plugin mounts so unrelated
 * plugins (e.g. thousands of telecommand definitions) are never loaded.
 */
export function shouldMountPlugin(panelIds: string | readonly string[]): boolean {
  const standalone = getStandaloneWindow();
  if (!standalone) return true;
  const list = typeof panelIds === 'string' ? [panelIds] : panelIds;
  return list.includes(standalone.pluginId);
}

export function isDetachablePlugin(panelId: string): boolean {
  return DETACHABLE_PLUGIN_IDS.has(panelId);
}

export function formatStandaloneTitle(label: string, instanceNumber: number, modelName?: string): string {
  const base = instanceNumber > 1 ? `${label} (${instanceNumber})` : label;
  const trimmed = modelName?.trim();
  return trimmed ? `${base} — ${trimmed}` : base;
}

/** Work in CSS pixels so the drag boundary follows the rendered rail at any zoom level. */
export function isOutsidePluginRail(clientX: number, clientY: number, rail?: Pick<DOMRectReadOnly, 'left' | 'top' | 'right' | 'bottom'>): boolean {
  if (!rail || rail.right <= rail.left || rail.bottom <= rail.top) return false;
  return clientX < rail.left || clientY < rail.top || clientX >= rail.right || clientY >= rail.bottom;
}

export function isOutsideViewport(clientX: number, clientY: number, viewportWidth: number, viewportHeight: number): boolean {
  return clientX < 0 || clientY < 0 || clientX > viewportWidth || clientY > viewportHeight;
}

/**
 * Apply requested OS window bounds once when a standalone --app window starts
 * in a shared Edge user-data-dir where Chromium may otherwise reuse the last
 * window's screen coordinates.
 */
export function applyInitialStandaloneBounds(config: StandaloneWindowConfig): void {
  if (typeof window === 'undefined' || !config.bounds) return;
  const appliedKey = `${SESSION_STORAGE_KEY}.positioned.${config.windowId}`;
  try {
    if (window.sessionStorage?.getItem(appliedKey)) return;
    window.sessionStorage?.setItem(appliedKey, '1');
  } catch {
    // Ignore sessionStorage failures.
  }
  const { x, y, width, height } = config.bounds;
  try {
    if (typeof window.moveTo === 'function') window.moveTo(x, y);
    if (typeof window.resizeTo === 'function') window.resizeTo(width, height);
  } catch {
    // Some hosts ignore script-driven window moves; OS launch flags still apply.
  }
}
