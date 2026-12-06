import type { Context } from '@deepseek-ai/cordis';
import path from 'node:path';
import { createServices, createTools, type LibraryOptions } from './tools/index.js';
import { resourceId } from './search/resources.js';
import { sourceResourceKind } from './resource-kinds.js';
import { integer, fail, errorResult } from './types.js';
import type {} from '@deepseek-ai/dsh-api-workspace-controller';
import type {} from '@deepseek-ai/dsh-system-prompt';
import type {} from '@deepseek-ai/dsh-workspace';
export { createServices, createTools } from './tools/index.js';
export { CatalogService } from './catalog/catalog.js';
export { ModelCommunicationSettingsService } from './catalog/communication-settings.js';
export type { CommunicationEndpoint, CommunicationTarget, ModelCommunicationSettings, CommunicationNativeAdapter } from './catalog/communication-settings.js';
export { ProjectService, projectFolders } from './catalog/project.js';
export { ResourceSearchService, ResourceResolver, resourceId } from './search/resources.js';
export { ResourceReaderService, decodeText, extractDocument } from './readers/reader.js';
export { NativeFileService } from './native/native.js';
export * from './types.js';
export const name = 'vtsuite-library';
export const inject = ['tools'];
export function apply(ctx: Context, config: LibraryOptions = {}) {
  if (config.catalogPath !== undefined && (!path.isAbsolute(config.catalogPath) || config.catalogPath.includes('\0'))) fail('INVALID_ARGUMENT', 'catalogPath 必须是绝对路径。');
  const options: LibraryOptions = {
    catalogPath: config.catalogPath,
    maxEntries: integer(config.maxEntries, 10000, 1, 100000, 'maxEntries'),
    maxDepth: integer(config.maxDepth, 12, 0, 32, 'maxDepth'),
    timeoutMs: integer(config.timeoutMs, 5000, 1, 30000, 'timeoutMs'),
  };
  // Cordis binds tools.register effects to this plugin's lifecycle scope.
  const services = createServices(options);
  ctx.provide('vtsuiteLibrary', services);
  ctx.inject(['workspaceController', 'workspaceRegistry'], ctx => {
    services.project.runtime = {
      async createWorkspace(root, title) {
        const result = await ctx.workspaceController.create({ path: root });
        // Model names need not be unique; native Workspace titles must be.
        // Keep the controller's valid default title when that name is in use.
        if (result.created && !ctx.workspaceRegistry.list().some(w => w.id !== result.workspace.workspaceId && w.title === title)) await ctx.workspaceController.rename({ workspaceId: result.workspace.workspaceId, title });
        return result.workspace;
      },
      async sessionWorkspace(sessionId) { return ctx.workspaceRegistry.list().find(w => w.sessionIds.some(id => id === sessionId))?.id; },
    };
    return () => { services.project.runtime = undefined; };
  });
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const result = await next();
    const sessionId = context.agent?.id;
    if (!sessionId) return result;
    const signal = context.signal ?? new AbortController().signal;
    try {
      const data = await services.catalog.load(signal);
      const model = await services.project.modelForSession(sessionId, signal, data);
      if (!model) return result;
      const sources = data.sources.filter(source => source.modelId === model.id).map(source => ({
        sourceId: source.id, path: source.absolutePath, category: source.category, kind: sourceResourceKind(source),
        ...(source.type === 'file' ? { resourceId: resourceId(source.id, '') } : {}),
      }));
      result.contexts.push({ name: 'vtsuite:model', interpolate: false, text: JSON.stringify({
        modelId: model.id, name: model.name, rootPath: model.rootPath ?? null, workspaceId: model.workspaceId ?? null,
        sources, scope: '此会话已绑定上述型号。资料权限由 Host 校验；通用 DSH 工具遵循其自身权限。',
      }) });
      // Keep signed-in model facts (including user-chosen paths and labels) in
      // runtime context. Only static plugin instructions belong in the system section.
      const available = (name: string) => result.tools.some(tool => tool.name === name);
      const guidance = [
        'VTSuite 型号任务选择覆盖请求的最小工具集合。用户给出的准确 ID、名称和当前型号上下文可直接用作输入；找不到、存在歧义、返回部分结果或用户明确要求检查时，再读取相应目录、定义或详细状态。',
      ];
      if (available('vtsuite_history_investigate')) guidance.push(
        '历史取证：录制和变量都已给出时，首个业务动作是单独调用 vtsuite_history_investigate。sourceId 接受录制 session ID，variableIds 接受给出的变量；全录制范围由 Host 冻结。sources、variables 用于发现未知目标，不是冻结的前置条件。',
        '把同一条请求中的原包、条件区间、开图、暂停回放一次交给 investigate：按要求选 packetAt、intervalCondition、openPlot、startReplay。定位首个匹配区间时由工具决定目标纳秒。成功回执已含冻结证据、样本/区间、图和回放标识，原包长度直接取 packetByteCount。按用户要求给出摘要并暂停。describe 用于既有查询的独立复查，或补充本次回执没有的信息。',
      );
      if (available('vtsuite_history_finish')) guidance.push(
        '用户要求结束回放、核实实时值并交付报告时，用同一 queryId 调用 vtsuite_history_finish；需要的实时 ID 可放在 liveVariableIds。使用成功写入的路径、字节数、行数和图形 ID 回复；需要在 DSH 展示时原样传给 present。',
      );
      if (available('vtsuite_tm_live_snapshot')) guidance.push(
        '已知遥测 ID 的接收状态、最新值和质量用一次 vtsuite_tm_live_snapshot 返回。先按原名传 variableIds；仅当回执给出未解析或重名项，才按候选身份消歧。',
      );
      if (available('vtsuite_resource_search')) guidance.push(
        '按文件名查找并读取登记资料时用 vtsuite_resource_search 的 readUnique；已有 resourceId 时直接读取或定位。独立的只读请求可以在同一模型步骤中提出。',
      );
      guidance.push('成功的业务回执是答复依据。额外文件检查、重新生成文件或更改资料登记应对应用户当前的请求。');
      result.sections.push({ name: 'vtsuite:tool-routing', text: guidance.join('\n'), interpolate: false });
    } catch (error) {
      if (signal.aborted) throw error;
      if ((error as { status?: string })?.status === 'SESSION_MODEL_REBIND_REQUIRED') {
        result.contexts.push({ name: 'vtsuite:model-rebind-required', interpolate: false, text: JSON.stringify({ status: 'SESSION_MODEL_REBIND_REQUIRED', message: (error as Error).message, scope: '当前会话不能访问未关联型号的综合库资料；请先显式重新绑定型号。' }) });
        return result;
      }
      // A damaged/unreadable VTSuite catalog must not disable native DSH chat.
      // Tool execution still fails on the same catalog; no scope is inferred.
      result.contexts.push({ name: 'vtsuite:catalog-error', interpolate: false, text: JSON.stringify({ ...errorResult(error), note: '综合库暂不可读，不能推断型号关联；VTSuite 工具会返回相应错误，原登记文件保持不变。' }) });
    }
    return result;
  });
  for (const tool of createTools(services)) ctx.tools.register(tool);
}
