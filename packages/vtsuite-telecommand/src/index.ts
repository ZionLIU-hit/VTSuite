import type {} from '@deepseek-ai/dsh-system-prompt';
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
  if (typeof (ctx as { on?: unknown }).on === 'function') ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const result = await next();
    const signal = context.signal ?? new AbortController().signal;
    const scope = context as { agent?: { id?: string }; scope?: { id?: string; sessionId?: string } };
    const sessionId = scope.agent?.id ?? scope.scope?.id ?? scope.scope?.sessionId;
    if (!sessionId) return result;
    const matched = await service.resolveModelSession(sessionId, signal);
    if (!matched) return result;
    await service.policy.load();
    const questionTool = result.tools.find(tool => /ask_user|ask_question|user_question|question/i.test(tool.name))?.name;
    result.sections.push({
      name: 'vtsuite:vt-policy-rules',
      interpolate: false,
      text: service.policy.systemDirective(questionTool),
    });
    result.contexts.push({
      name: 'vtsuite:vt-policy',
      interpolate: false,
      text: `VTSuite 专业任务优先使用已注册的 vtsuite_* 工具，使用已绑定的型号与来源，缺少协议字段或资源身份时再查；协议修改走 propose→apply，编码与内存操作走原生 API，不用 shell 另写编码器。${service.policy.contextSummary()} VT 模式独立于 DSH 访问权限模式，不替代 Runtime 发令审核或真实目标接口变更审批。`,
    });
    return result;
  });
  void service.refreshPolicySessions().catch(() => {});
  ctx.effect(() => {
    let disposers: (() => void)[] = [];
    const refresh = () => {
      for (const dispose of disposers) dispose();
      disposers = createTelecommandTools(service, async (proposal, exec) => {
        const approval = ctx.get('approval') as unknown as { request(input: { agent: NonNullable<typeof exec.agent>; toolName: string; callId: typeof exec.callId; reason: string; signal: AbortSignal }): Promise<string> } | undefined;
        if (!approval || !exec.agent) return false;
        const outcome = await approval.request({ agent: exec.agent, toolName: exec.name, callId: exec.callId,
          reason: `应用协议草稿 ${proposal.draftId}；型号 ${proposal.modelId}；协议 ${proposal.protocolResourceId}；路径 ${proposal.sourcePath}；版本 ${proposal.expectedVersion}\n${JSON.stringify(proposal.diff)}`, signal: exec.signal });
        return outcome === 'allowed-once';
      }).map(tool => ctx.tools.register(tool));
      (ctx as unknown as { emit?(event: string): void }).emit?.('system-prompt/change');
    };
    refresh();
    const off = service.policy.subscribe(refresh);
    return () => { off(); for (const dispose of disposers) dispose(); };
  });
}
declare module '@deepseek-ai/cordis' { interface Context { vtsuiteTelecommand: TelecommandService } }
