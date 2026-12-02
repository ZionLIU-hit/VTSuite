import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type ParameterSchemaSpec } from '@deepseek-ai/dsh-tools';
import type { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { runtimeErrorResult } from '../../vtsuite-runtime-host/src/access.js';
import type {} from '../../vtsuite-runtime-host/src/index.js';
import { historyRemote } from './remote.js';
import { HistoryService, type HistoryRecord } from './service.js';

export const name = 'vtsuite-history';
export const inject = ['pluginPackages', 'typert', 'vtsuiteRuntime', 'vtsuiteLibrary', 'tools'];

class HistoryGateway extends TypertRemoteService {
  static inject = ['typert', 'vtsuiteHistoryService'];
  constructor(ctx: Context) {
    super(ctx, 'vtsuiteHistoryUi', { namespace: 'vtsuiteHistory' });
    (ctx.typert as TypertRegistry).register({
      package: historyRemote.package, face: 'host', schemas: [],
      model: { services: [], events: [], objects: [] }, invocations: historyRemote.descriptors,
    });
  }

  @Remote
  async request(operation: string, args: HistoryRecord, signal: AbortSignal) {
    try {
      const result = await this.ctx.vtsuiteHistoryService.forUi(operation, args, signal);
      return JSON.parse(JSON.stringify(result)) as HistoryRecord;
    } catch (error) { return runtimeErrorResult(error, signal); }
  }
}

const str = (description: string, required = false) => ({ type: 'string' as const, description, ...(required ? { required: true as const } : {}) });
const list = (description: string) => ({ type: 'array' as const, description, required: true as const, items: { type: 'string' as const } });
const sourceType = { type: 'string' as const, enum: ['native', 'tdm'], description: 'VTM 共享录制或旧 TDM 试验。', required: true as const };
const queryId = str('由历史查询创建的结果 ID，绑定当前型号和 Oracle 连接。', true);
const modelId = str('省略时使用真实 DSH 会话关联的型号。');
const paging = { limit: { type: 'integer' as const, description: '每页行数，最多 500。' }, afterCursor: str('上页给出的继续游标。') };
function registerTools(ctx: Context, service: HistoryService) {
  const register = (suffix: string, operation: string, description: string, parameters: ParameterSchemaSpec) => {
    ctx.tools.register(defineTool({
      name: 'vtsuite_history_' + suffix, description, parameters: { modelId, ...parameters },
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, execution) {
        try { return JSON.parse(JSON.stringify(await service.forAgent(operation, args, execution.agent?.id, execution.signal))); }
        catch (error) { return JSON.parse(JSON.stringify(runtimeErrorResult(error, execution.signal))); }
      },
    }));
  };
  register('sources', 'sources.list', '读取当前型号已配置 Oracle 连接上的录制或 TDM 试验目录。', { sourceType, ...paging });
  register('variables', 'variables.list', '读取指定 Oracle 归档的参数目录，返回用于查询的参数身份。', {
    sourceType, sourceId: str('来源 ID。', true), ...paging,
  });
  register('open', 'query.open', '在 Oracle 上建立一个只读历史查询并冻结其归档提交边界。', {
    sourceType, sourceIds: list('明确的归档来源 ID。'), variableIds: list('保持所需输出顺序的参数 ID。'),
    fromNs: str('包含的接收时间下界，Unix 纳秒十进制字符串。', true),
    toNs: str('排除的接收时间上界，Unix 纳秒十进制字符串。', true),
  });
  register('page', 'query.page', '按冻结结果读取一页历史数据。', {
    queryId, ...paging, sampling: { type: 'string', enum: ['raw', 'second'], description: '原始采样或每秒末次。' },
  });
  register('packet', 'query.packet', '按查询结果行的归档会话与物理序号读取原始报文。', {
    queryId, sessionId: str('行所属会话或归档。', true), sequence: str('物理包序号十进制字符串。', true),
  });
  register('close', 'query.close', '关闭已读取完成的历史查询结果。', { queryId });
}

export function apply(ctx: Context) {
  const service = new HistoryService(ctx.vtsuiteRuntime, ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>);
  ctx.provide('vtsuiteHistoryService', service);
  ctx.effect(() => () => service.dispose());
  ctx.plugin(HistoryGateway);
  registerTools(ctx, service);
}

declare module '@deepseek-ai/cordis' { interface Context { vtsuiteHistoryService: HistoryService } }
