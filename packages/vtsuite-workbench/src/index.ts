import type { Context } from '@deepseek-ai/cordis';
import * as library from '../../vtsuite-library/src/index.js';
import * as runtime from '../../vtsuite-runtime-host/src/index.js';
import * as events from '../../vtsuite-events/src/index.js';
import * as telecommand from '../../vtsuite-telecommand/src/index.js';
import * as telemetry from '../../vtsuite-telemetry/src/index.js';
import * as monitoring from '../../vtsuite-monitoring/src/index.js';
import * as history from '../../vtsuite-history/src/index.js';
import * as testing from '../../vtsuite-testing/src/index.js';
import * as libraryUi from '../../vtsuite-library-ui/src/index.js';
import * as telecommandUi from '../../vtsuite-telecommand-ui/src/index.js';
import * as telemetryUi from '../../vtsuite-telemetry-ui/src/index.js';
import { resolveOptions, type WorkbenchOptions } from './config.js';

export const name = 'vtsuite-workbench';
export const inject = ['pluginPackages', 'tools'];

// Cordis owns every child scope. Keep the service dependencies local so a
// headless host can register tools without waiting for the UI or a web session.
export async function apply(ctx: Context, config: WorkbenchOptions = {}) {
  const packages = ctx.get('pluginPackages') as { resolution?: { profileDir?: string } };
  const profile = packages.resolution?.profileDir;
  if (!profile) throw new Error('VTSuite 工作台需要 DSH Profile。');
  const { runtimeDiagnostics, ...settings } = config;
  const options = resolveOptions(profile, settings);
  const { disabled } = options;
  if (disabled.has(library.name)) return;
  const reasons = Object.fromEntries([...disabled].map(id => {
    if (disabled.has(runtime.name) && id !== libraryUi.name) return [id, '原生运行服务已禁用。'];
    if (id === testing.name || id === 'vtsuite-testing-ui') {
      if (disabled.has(telecommand.name) || disabled.has(telemetry.name)) return [id, '测试执行需要同时启用遥测和遥控。'];
    }
    if ([monitoring.name, history.name, telemetryUi.name].includes(id) && disabled.has(telemetry.name))
      return [id, '遥测服务已禁用。'];
    if (id === telecommandUi.name && disabled.has(telecommand.name)) return [id, '遥控服务已禁用。'];
    return [id, '当前工作台配置已禁用此功能。'];
  }));
  ctx.provide('vtsuiteWorkbenchFeatures', { disabled: [...disabled], reasons });
  await ctx.plugin(library, options.library);
  if (!disabled.has(runtime.name)) await ctx.plugin(runtime, {
    ...options.runtime, tcCoreEnabled: !disabled.has(telecommand.name), tmCoreEnabled: !disabled.has(telemetry.name),
    testEnabled: !disabled.has(testing.name), runtimeDiagnostics: runtimeDiagnostics === true,
  });
  for (const service of [events, telecommand, telemetry, monitoring, history, testing, telecommandUi, telemetryUi]) {
    if (!disabled.has(service.name)) await ctx.plugin(service);
  }
  // The library also answers the client's feature lookup when its panel is off.
  await ctx.plugin(libraryUi);
}
