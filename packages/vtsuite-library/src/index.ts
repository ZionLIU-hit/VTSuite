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
      const guidance = [
        '处理当前型号任务时可直接使用上述标识，缺少或需要刷新信息时再列型号、来源或协议。一次响应可发出多个互不依赖的读取。',
        '导出成功后，直接按工具回执报告路径、行数与大小。需要在 DSH 展示文件时，把回执路径原样交给 present。用户要求额外核验或工具报错时再定位和读取文件；登记、撤销来源及重新生成报告需要对应的用户请求。',
      ];
      if (ctx.tools.get?.('vtsuite_history_investigate')) guidance.push(
        '用户已给录制和变量时，直接调用 vtsuite_history_investigate；它可自行定位登记目录、取录制时间范围、用区间首样本定位。若同时要求出图和暂停回放，在这一次调用传 openPlot:true、startReplay:true；省略 replayTargetNs 即按首个匹配区间定位。续办沿用 queryId。退出回放、读实时值与导出用 vtsuite_history_finish。');
      if (ctx.tools.get?.('vtsuite_tm_live_snapshot')) guidance.push(
        '查当前接收状态和已知遥测 ID 的最新值，直接用 vtsuite_tm_live_snapshot；包含真实值、质量和数据来源。');
      result.contexts.push({ name: 'vtsuite:tool-routing', text: guidance.join('\n'), interpolate: false });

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
