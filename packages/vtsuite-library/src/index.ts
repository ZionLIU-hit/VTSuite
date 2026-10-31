import type { Context } from '@deepseek-ai/cordis';
import path from 'node:path';
import { createServices, createTools, type LibraryOptions } from './tools/index.js';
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
      const model = await services.project.modelForSession(sessionId, signal);
      if (!model) return result;
      const data = await services.catalog.load(signal);
      result.contexts.push({ name: 'vtsuite:model', interpolate: false, text: JSON.stringify({ modelId: model.id, name: model.name, rootPath: model.rootPath ?? null, workspaceId: model.workspaceId ?? null, sources: data.sources.filter(s => s.modelId === model.id).map(s => ({ sourceId: s.id, path: s.absolutePath, category: s.category })), scope: 'VTSuite 资料工具由 Host 校验型号范围；DSH 通用工具遵循其独立权限策略，工作目录不代表严格读取隔离。' }) });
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
