import { readFileSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { resolveCatalogScalar } from '../../vtsuite-library/src/catalog/catalog.js';
import { parseDocument } from 'yaml';
import type { LibraryOptions } from '../../vtsuite-library/src/tools/index.js';

export interface WorkbenchOptions extends LibraryOptions {
  runtimeDiagnostics?: boolean;
  tcEnabled?: boolean;
  tmEnabled?: boolean;
  disabled?: string[];
}

const moduleIds = [
  'vtsuite-library', 'vtsuite-runtime-host', 'vtsuite-events', 'vtsuite-library-ui',
  'vtsuite-telecommand', 'vtsuite-telecommand-ui', 'vtsuite-telemetry', 'vtsuite-telemetry-ui',
  'vtsuite-monitoring', 'vtsuite-history', 'vtsuite-testing', 'vtsuite-testing-ui',
];

type ProfilePatch = {
  id: string;
  name?: string;
  disabled?: boolean;
  config?: WorkbenchOptions;
};

// DSH no longer applies overrides addressed to removed entries. Only read the old
// Profile layer, never write it or evaluate its !!js expressions.
function legacyOverrides(profile: string): ProfilePatch[] {
  let text: string;
  try { text = readFileSync(path.join(profile, 'cordis.patch.yml'), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (!text.includes('vtsuite-')) return [];
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error('无法读取 VTSuite 旧版 Profile 配置，请检查 cordis.patch.yml。');
  const patches = doc.toJS();
  if (!Array.isArray(patches)) throw new Error('VTSuite Profile 补丁必须是列表。');
  const selected: ProfilePatch[] = [];
  for (const [index, patch] of patches.entries()) {
    if (!patch || !moduleIds.includes(patch.id)) continue;
    selected.push(patch);
    const config = patch.config;
    if (patch.id === 'vtsuite-library' && config?.catalogPath !== undefined) {
      const base = process.env.LOCALAPPDATA ?? path.join(homedir(), 'AppData', 'Local');
      const resolved = resolveCatalogScalar(doc.getIn([index, 'config', 'catalogPath'], true), base);
      if (resolved) config.catalogPath = resolved;
      else console.warn('[VTSuite] cordis.patch.yml 第 ' + (index + 1) +
        ' 项 catalogPath 无法解析。不会执行 !!js，请使用绝对路径或受支持的 LOCALAPPDATA 表达式。');
    }
    if (patch.id === 'vtsuite-runtime-host' && config) {
      for (const key of ['tcEnabled', 'tmEnabled']) {
        if (config[key] !== undefined && typeof config[key] !== 'boolean')
          console.warn('[VTSuite] cordis.patch.yml 第 ' + (index + 1) + ' 项 ' + key +
            ' 必须是布尔值。已按 false 处理，请直接填写 true 或 false，勿使用 !!js。');
      }
    }
  }
  return selected;
}

export function resolveOptions(profile: string, options: WorkbenchOptions) {
  const legacy = legacyOverrides(profile);
  const disabled = new Set<string>();
  const library: LibraryOptions = {};
  let tcEnabled = true, tmEnabled = true;
  for (const { id, name, disabled: off, config } of legacy) {
    if (off !== undefined && typeof off !== 'boolean') throw new Error('无法解析旧组件开关 ' + id);
    if (off === true) disabled.add(id);
    if (off === false) disabled.delete(id);
    if (id === 'vtsuite-runtime-host' && config) {
      if (config.tcEnabled !== undefined) tcEnabled = config.tcEnabled === true;
      if (config.tmEnabled !== undefined) tmEnabled = config.tmEnabled === true;
    }
    // An old name assertion makes DSH skip even a matching row id.
    if (id === 'vtsuite-library' && name === '@vtsuite/library' && config) {
      if (config.catalogPath !== undefined) library.catalogPath = config.catalogPath;
      if (config.maxEntries !== undefined) library.maxEntries = config.maxEntries;
      if (config.maxDepth !== undefined) library.maxDepth = config.maxDepth;
      if (config.timeoutMs !== undefined) library.timeoutMs = config.timeoutMs;
    }
  }
  const { disabled: off = [], tcEnabled: tc = true, tmEnabled: tm = true, ...settings } = options;
  if (!Array.isArray(off) || off.some(id => !moduleIds.includes(id))) throw new Error('工作台 disabled 包含未知的组件。');
  if (typeof tc !== 'boolean' || typeof tm !== 'boolean') throw new Error('tcEnabled 和 tmEnabled 必须为布尔值。');
  for (const id of off) disabled.add(id);
  // The Host, client views and Agent tools all consume the native dependency closure.
  if (!tc || !tcEnabled) disabled.add('vtsuite-telecommand');
  if (!tm || !tmEnabled) disabled.add('vtsuite-telemetry');
  if (disabled.has('vtsuite-runtime-host')) {
    for (const id of ['vtsuite-events', 'vtsuite-telemetry', 'vtsuite-history', 'vtsuite-testing']) disabled.add(id);
  }
  if (disabled.has('vtsuite-events')) disabled.add('vtsuite-telecommand');
  if (disabled.has('vtsuite-telecommand')) disabled.add('vtsuite-telecommand-ui');
  if (disabled.has('vtsuite-telemetry')) {
    disabled.add('vtsuite-telemetry-ui');
    disabled.add('vtsuite-monitoring');
    disabled.add('vtsuite-history'); // HistoryService acquires TM.
  }
  if (disabled.has('vtsuite-telecommand') || disabled.has('vtsuite-telemetry')) disabled.add('vtsuite-testing');
  if (disabled.has('vtsuite-testing')) disabled.add('vtsuite-testing-ui');
  return {
    library: { ...library, ...settings }, disabled,
    runtime: {
      tcEnabled: tc && tcEnabled && !disabled.has('vtsuite-telecommand'),
      tmEnabled: tm && tmEnabled && !disabled.has('vtsuite-telemetry'),
    },
  };
}
