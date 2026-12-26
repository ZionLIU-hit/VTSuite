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
  const options = resolveOptions(profile, config);
  const { disabled } = options;
  if (disabled.has(library.name)) return;
  ctx.provide('vtsuiteWorkbenchFeatures', { disabled: [...disabled] });
  await ctx.plugin(library, options.library);
  if (!disabled.has(runtime.name)) await ctx.plugin(runtime, options.runtime);
  for (const service of [events, telecommand, telemetry, monitoring, history, testing, telecommandUi, telemetryUi]) {
    if (!disabled.has(service.name)) await ctx.plugin(service);
  }
  // The library also answers the client's feature lookup when its panel is off.
  await ctx.plugin(libraryUi);
}
