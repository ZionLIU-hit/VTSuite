import type { Context } from '@deepseek-ai/cordis';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import type {} from '../../vtsuite-runtime-host/src/index.js';
import type {} from '../../vtsuite-events/src/index.js';
import { TelecommandService } from './service.js';
import { createTelecommandTools } from './tools.js';
export { TelecommandService, telecommandMethods } from './service.js';
export { createTelecommandTools } from './tools.js';
export const name = 'vtsuite-telecommand';
export const inject = ['vtsuiteRuntime', 'vtsuiteLibrary', 'vtsuiteEvents', 'tools'];
export function apply(ctx: Context) {
  const service = new TelecommandService(ctx.vtsuiteRuntime, ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>, ctx.vtsuiteEvents);
  ctx.provide('vtsuiteTelecommand', service);
  ctx.effect(() => { void service.initialize(); return () => service.dispose(); });
  for (const tool of createTelecommandTools(service)) ctx.tools.register(tool);
}
declare module '@deepseek-ai/cordis' { interface Context { vtsuiteTelecommand: TelecommandService } }
