import { createSearchMatcher } from '../search/matcher.js';
import { defineTool, type ParameterSchemaSpec, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { communicationSettingsFor } from '../catalog/communication-settings.js';
import { CatalogService } from '../catalog/catalog.js';
import { ProjectService } from '../catalog/project.js';
import { decodeResourceId } from '../search/resources.js';
import { ResourceResolver, ResourceSearchService, sourceRoot } from '../search/resources.js';
import { ResourceReaderService } from '../readers/reader.js';
import { NativeFileService, type NativeAdapter } from '../native/native.js';
import { errorResult, text, checkSignal, fail } from '../types.js';
import { RESOURCE_KINDS, sourceResourceKind } from '../resource-kinds.js';

const string = (description: string, required = false) => ({ type: 'string' as const, description, ...(required ? { required: true as const } : {}) });
const modelId = string('当前型号上下文或 vtsuite_model_list/create 返回的稳定型号 ID；上下文已给时直接使用。', true);
const sourceId = string('当前型号上下文或 vtsuite_source_list/register 返回的来源 ID；上下文已给时直接使用。', true);
const resourceId = string('当前型号上下文、用户提供或搜索结果中的完整 resourceId；已知时直接使用。不可用路径替代。', true);
const metadata = {
  displayName: string('可选显示名称；空字符串清除。'),
  category: string('可选资料分类；空字符串清除。'),
  resourceKind: { type: 'string' as const, enum: [...RESOURCE_KINDS], description: '资料用途：tc_protocol遥控协议、tm_protocol遥测协议、command_library指令库BIN、test_specification测试细则、unspecified未分类。旧记录不根据扩展名自动分类。' },
  tags: { type: 'array' as const, items: { type: 'string' as const }, description: '最多 32 个标签；空数组清除。' },
};
const concurrentReads = new Set(['model_list', 'source_list', 'resource_search', 'resource_read']);
export interface LibraryOptions { catalogPath?: string; maxEntries?: number; maxDepth?: number; timeoutMs?: number }
export function createServices(options: LibraryOptions = {}, native?: NativeAdapter) {
  const catalog = new CatalogService(options.catalogPath);
  const resolver = new ResourceResolver(catalog);
  const search = new ResourceSearchService(catalog, { maxEntries: options.maxEntries ?? 50000, maxDepth: options.maxDepth ?? 12, timeoutMs: options.timeoutMs ?? 15000 });
  return { catalog, communications: communicationSettingsFor(catalog), project: new ProjectService(catalog), resolver, search, reader: new ResourceReaderService(resolver), native: new NativeFileService(resolver, native) };
}
export function createTools(services: ReturnType<typeof createServices>): ToolDefinition[] {
  const { catalog, search, reader, native } = services;
  const tool = (name: string, description: string, parameters: ParameterSchemaSpec, run: (args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>) => defineTool({
    name: 'vtsuite_' + name, description, parameters,
    isConcurrencySafe: args => concurrentReads.has(name)
      || (name === 'resource_locate' && args.revealInExplorer !== true),
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      try {
        checkSignal(exec.signal);
        const input = { ...args };
        const sessionId = exec.agent?.id;
        const data = sessionId ? await catalog.load(exec.signal) : undefined;
        const model = sessionId ? await services.project.modelForSession(sessionId, exec.signal, data) : undefined;
        if (model && data) {
          if (name === 'model_create') fail('MODEL_SCOPE_DENIED', '型号会话中不能新建其他型号，请从型号工作台创建。');
          if (input.modelId && input.modelId !== model.id) fail('MODEL_SCOPE_DENIED', '此会话只能访问其关联型号的综合库资料。');
          const sid = input.resourceId ? decodeResourceId(text(input.resourceId, 'resourceId', true, 48000))[0] : input.sourceId;
          if (sid && !data.sources.some(s => s.id === sid && s.modelId === model.id)) fail('MODEL_SCOPE_DENIED', '该来源或文件不属于当前会话关联的型号。');
          if (['source_list', 'source_register', 'resource_search', 'model_update'].includes(name)) input.modelId = model.id;
          const value = await run(input, exec.signal);
          if (name === 'model_list') return { ...(value as object), models: (value as { models: { id: string }[] }).models.filter(m => m.id === model.id) };
          return JSON.parse(JSON.stringify(value));
        }
        return JSON.parse(JSON.stringify(await run(input, exec.signal)));
      }
      catch (error) { return JSON.parse(JSON.stringify(errorResult(error, exec.signal))); }
    },
  });
  return [
    tool('model_create', '新建 VTSuite 本地型号。提供 rootPath 时准备四个工程目录和 DSH 工作区；Git 默认不初始化。', { name: string('型号名称，必填。', true), code: string('可选型号编码。'), description: string('可选型号说明。'), rootPath: string('可选主文件夹绝对路径。'), initializeGit: { type: 'boolean', description: '仅在明确要求时初始化本地 Git，默认 false。' } }, async (args, signal) => {
      if (args.rootPath) return services.project.initialize(args, signal);
      const m = await catalog.create(args, signal); return { status: 'OK', ...m, modelId: m.id };
    }),
    tool('model_list', '列出或按名称、编码、说明查找型号及登记来源数量。', { query: string('可选查询词。') }, async (args, signal) => {
      const matches = createSearchMatcher(text(args.query, 'query')), data = await catalog.load(signal);
      return { status: 'OK', models: data.models.filter(m => matches([m.name, m.code, m.description])).map(m => ({ ...m, modelId: m.id, sourceCount: data.sources.filter(s => s.modelId === m.id).length })) };
    }),
    tool('model_update', '修改型号名称、编码或说明，内部 modelId 保持稳定。', { modelId, name: string('新的型号名称。'), code: string('新的型号编码。'), description: string('新的说明。') }, async (args, signal) => {
      const m = await catalog.updateModel(args, signal); return { status: 'OK', ...m, modelId: m.id };
    }),
    tool('source_register', '登记 Host 上现有文件或目录的引用；不复制、改名或修改原文件。', { modelId, path: string('Windows Host 上的完整绝对文件或目录路径。', true), ...metadata }, async (args, signal) => {
      const s = await catalog.register(args, signal); return { ...s, resourceKind: sourceResourceKind(s), sourceId: s.id, path: s.absolutePath, exists: true, status: 'OK' };
    }),
    tool('source_list', '列出已登记来源、路径、所属型号和当前可访问状态；不可访问时保留登记。', { modelId: string('可选型号 ID。') }, async (args, signal) => {
      const mid = text(args.modelId, 'modelId'), data = await catalog.load(signal);
      if (mid && !data.models.some(m => m.id === mid)) fail('NOT_FOUND', '型号不存在。');
      const sources = [];
      for (const s of data.sources.filter(s => !mid || s.modelId === mid)) {
        checkSignal(signal);
        try { await sourceRoot(s, signal); sources.push({ ...s, resourceKind: sourceResourceKind(s), sourceId: s.id, path: s.absolutePath, exists: true, status: 'OK' }); }
        catch (error) { checkSignal(signal); const result = errorResult(error); sources.push({ ...s, resourceKind: sourceResourceKind(s), sourceId: s.id, path: s.absolutePath, exists: false, ...result }); }
      }
      return { status: 'OK', sources };
    }),
    tool('source_update', '修改资料来源登记路径或元数据，立即生效；绝不移动原文件。', { sourceId, path: string('新的现有绝对文件或目录路径。'), ...metadata }, async (args, signal) => {
      const s = await catalog.updateSource(args, signal); return { status: 'OK', ...s, sourceId: s.id, path: s.absolutePath };
    }),
    tool('source_unregister', '只取消 VTSuite 来源登记，绝不删除磁盘文件。', { sourceId }, async (args, signal) => {
      const s = await catalog.unregister(text(args.sourceId, 'sourceId', true), signal); return { status: 'OK', sourceId: s.id, originalFilesUnchanged: true };
    }),
    tool('resource_search', '按文件名、相对路径、来源显示名称、分类及标签搜索实际磁盘文件。结果已包含文件名、路径和 resourceId；只查文件名或路径时直接使用结果，不必另调 resource_locate。按需遍历，支持新增、改名；需要读取唯一匹配的文件时设 readUnique:true；搜索词匹配文件登记信息。PARTIAL_RESULT 表示触发限制或存在不可访问条目。', {
      readUnique: { type: 'boolean', description: '在首轮搜索仅有一个完整匹配时一起读取正文预览。' },
      maxChars: { type: 'integer', description: '正文预览最大字符数，1–32000。' },
      query: string('搜索词（可为空以列出资源）。', true), modelId: string('可选型号 ID。'), sourceId: string('可选来源 ID。'), limit: { type: 'integer', description: '返回数量 1–100，默认 30。' }, offset: { type: 'integer', description: '按需分页偏移，默认 0。目录变化后从 0 重新搜索。' },
    }, async (args, signal) => {
      const found = await search.search({ query: text(args.query, 'query'), modelId: text(args.modelId, 'modelId') || undefined, sourceId: text(args.sourceId, 'sourceId') || undefined, limit: args.limit as number | undefined, offset: args.offset as number | undefined }, signal);
      if (args.readUnique !== true || Number(args.offset ?? 0) !== 0 || found.partial || found.results.length !== 1) return found;
      try {
        const preview = await reader.read(found.results[0]!.resourceId, 0, args.maxChars, signal);
        return { ...found, preview };
      } catch (error) {
        checkSignal(signal);
        return { ...found, previewError: errorResult(error) };
      }
    }),
    tool('resource_read', '使用已知 resourceId 直接从当前磁盘读取登记资料正文；回执同时包含文件名、格式、修改时间和正文，不需先调用 resource_locate。支持文本、DOCX、文本 PDF、XLSX；可通过 nextOffset 分段读取。', {
      resourceId, offset: { type: 'integer', description: '字符偏移，默认 0；文件修改后应从 0 开始。' }, maxChars: { type: 'integer', description: '本次最多返回字符数 1–32000，默认 8000。' },
    }, async (args, signal) => reader.read(text(args.resourceId, 'resourceId', true, 48000), args.offset, args.maxChars, signal)),
    tool('resource_locate', '查询登记文件的绝对路径、相对路径、来源和文件状态；仅在用户需要这些位置元数据时调用。若用户明确要求在 Windows 文件资源管理器中选中文件，传 revealInExplorer:true；默认 false 时不会执行界面定位。正文由 resource_read 返回，文件名由 resource_search/resource_read 返回。', {
      resourceId, revealInExplorer: { type: 'boolean', description: '仅用户要求在资源管理器中选中文件时设 true；默认 false，不执行界面定位。' },
    }, async (args, signal) => native.locate(text(args.resourceId, 'resourceId', true, 48000), args.revealInExplorer === true, signal)),
    tool('resource_open', '用户明确要求用 Windows 默认程序打开已知 resourceId 时直接调用；不需要先查询 resource_locate。OPEN_REQUEST_ACCEPTED 仅表示系统接收请求。若用户要求在资源管理器中选中文件，请用 resource_locate 并设置 revealInExplorer:true。', { resourceId }, async (args, signal) => native.open(text(args.resourceId, 'resourceId', true, 48000), signal)),
  ];
}
