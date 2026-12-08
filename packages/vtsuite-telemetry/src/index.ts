import type { Context } from '@deepseek-ai/cordis';
import type {} from '../../vtsuite-runtime-host/src/index.js';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { TelemetryService } from './service.js';
import { createTelemetryTools } from './tools.js';
export { TelemetryService, telemetryMethods } from './service.js';
export { createTelemetryTools } from './tools.js';
export const name = 'vtsuite-telemetry';
export const inject = ['vtsuiteRuntime', 'vtsuiteLibrary', 'tools'];
export function apply(ctx: Context) {
  const service = new TelemetryService(ctx.vtsuiteRuntime, ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>);
  ctx.provide('vtsuiteTelemetry', service);
  ctx.effect(() => { void service.initialize(); return () => service.dispose(); });
  ctx.effect(() => {
    let disposers: (() => void)[] = [];
    const refresh = () => {
      for (const dispose of disposers) dispose();
      disposers = createTelemetryTools(service, async (proposal, execution) => {
        const approval = ctx.get('approval') as unknown as { request(input: { agent: NonNullable<typeof execution.agent>; toolName: string; callId: typeof execution.callId; reason: string; signal: AbortSignal }): Promise<string> } | undefined;
        if (!approval || !execution.agent) return false;
        return await approval.request({ agent: execution.agent, toolName: execution.name, callId: execution.callId, reason: `应用遥测协议草稿 ${proposal.draftId}；型号 ${proposal.modelId}；协议 ${proposal.protocolResourceId}；版本 ${proposal.expectedVersion}\n${JSON.stringify(proposal.diff)}`, signal: execution.signal }) === 'allowed-once';
      }).map(tool => ctx.tools.register(tool));
    };
    refresh();
    const off = service.policy.subscribe(refresh);
    return () => { off(); for (const dispose of disposers) dispose(); };
  });
}
declare module '@deepseek-ai/cordis' { interface Context { vtsuiteTelemetry: TelemetryService } }
