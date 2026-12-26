import { mountControlStyles, mountSharedStyles } from './client-styles.js';
import type { Context } from '@deepseek-ai/cordis';
import { eventsRemote } from '../../vtsuite-events/src/remote.js';
import { mountLibrary } from '../../vtsuite-library-ui/src/client.js';
import { shouldMountPlugin } from '../../vtsuite-library-ui/src/standalone-window.js';
import { mountTelecommand } from '../../vtsuite-telecommand-ui/src/client.js';
import { telecommandRemote } from '../../vtsuite-telecommand-ui/src/remote.js';
import { mountTelemetry } from '../../vtsuite-telemetry-ui/src/client.js';
import { telemetryRemote } from '../../vtsuite-telemetry-ui/src/remote.js';
import { mountMonitoring } from '../../vtsuite-monitoring/src/client.js';
import { monitoringRemote } from '../../vtsuite-monitoring/src/remote.js';
import { mountHistory, mountReportPlot } from '../../vtsuite-history/src/client.js';
import { historyRemote } from '../../vtsuite-history/src/remote.js';
import { mountTesting } from '../../vtsuite-testing-ui/src/client.js';
import { testingRemote } from '../../vtsuite-testing/src/remote.js';

export const inject = ['slots', 'layout', 'remote', 'remote.vtsuiteLibrary', 'sessions', 'conversation', 'uiConversation', 'uiWorkspace'];

// Preserve the existing panel routes and window ownership groups. A detached
// editor consumes several service contracts without starting their UI clients.
const views = [
  { id: 'vtsuite-telecommand-ui', panels: ['vtsuite-telecommand'], remote: telecommandRemote, apply: mountTelecommand },
  { id: 'vtsuite-telemetry-ui', panels: ['vtsuite-telemetry'], remote: telemetryRemote, apply: mountTelemetry },
  { id: 'vtsuite-monitoring', panels: ['vtsuite-monitoring'], remote: monitoringRemote, apply: mountMonitoring },
  { id: 'vtsuite-history', panels: ['vtsuite-history'], remote: historyRemote, apply: mountHistory },
  { id: 'vtsuite-testing-ui', panels: ['vtsuite-testing', 'vtsuite-testing-run'], remote: testingRemote, apply: mountTesting },
];
const testingDependencies = new Set([telecommandRemote, telemetryRemote, monitoringRemote, historyRemote]);

export async function apply(ctx: Context, config: {
  disabled?: string[];
  initializeLibrary?: (controller: Context['vtsuiteWorkbench']['library']) => void;
} = {}) {
  const disabled = new Set(config.disabled);
  if (disabled.has('vtsuite-library-ui')) return;

  const enabled = views.filter(view => !disabled.has(view.id));
  const active = enabled.filter(view => shouldMountPlugin(view.panels));
  const testing = active.some(view => view.remote === testingRemote);
  const eventsEnabled = !disabled.has('vtsuite-events');
  const contracts = new Set(active.map(view => view.remote));
  if (testing) {
    for (const { remote } of enabled) if (testingDependencies.has(remote)) contracts.add(remote);
  }

  // DSH owns each $mount via callerCtx.effect. One mount per contract and only
  // one disposer, even if a controller is unloaded/restarted independently.
  if (eventsEnabled) await ctx.remote.$mount(eventsRemote);
  for (const contract of contracts) await ctx.remote.$mount(contract);
  await ctx.plugin({
    name: 'vtsuite-library-ui', inject: eventsEnabled ? ['remote.vtsuiteEvents'] : [], apply: mountLibrary,
  }, { eventsEnabled, disabled: config.disabled, initializeLibrary: config.initializeLibrary });
  const activeIds = new Set(active.map(view => view.id));
  mountSharedStyles(ctx, activeIds, disabled);
  if (contracts.has(historyRemote)) {
    await ctx.plugin({ name: 'vtsuite-report-plot', inject: ['vtsuiteWorkbench', 'remote.vtsuiteHistory'], apply: mountReportPlot });
  }
  for (const { id, remote, apply } of active) {
    await ctx.plugin({ name: id, inject: ['vtsuiteWorkbench', 'remote.' + remote.descriptors[0].namespace], apply });
  }
  mountControlStyles(ctx, activeIds);
}
