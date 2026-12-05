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
      return result;
    } catch (error) { return runtimeErrorResult(error, signal); }
  }
}

const str = (description: string, required = false) => ({ type: 'string' as const, description, ...(required ? { required: true as const } : {}) });
const list = (description: string) => ({ type: 'array' as const, description, required: true as const, items: { type: 'string' as const } });
const queryId = str('由历史查询创建的结果 ID，绑定当前型号、录制来源和冻结时间范围。', true);
const modelId = str('省略时使用真实 DSH 会话关联的型号。');
const paging = { limit: { type: 'integer' as const, description: '每页行数，最多 500。' }, afterCursor: str('上页给出的继续游标。') };
const offsetPaging = { limit: paging.limit, offset: { type: 'integer' as const, description: '从零开始的目录偏移量。' } };
const optionalList = (description: string) => ({ type: 'array' as const, description, items: { type: 'string' as const } });
const identityObject = {
  type: 'object' as const, additionalProperties: true as const,
  description: '分页行或历史曲线返回的完整 sampleIdentity。精确取样应原样传回。',
  properties: {
    telemetryId: str('样本所属变量 ID。'), sessionId: str('样本所属录制会话 ID。'),
    recordingId: str('旧版身份中的录制 ID。'),
    timeNs: str('接收时间，十进制纳秒字符串。'), sequence: str('物理包序号，十进制字符串。'),
    logicalFrame: { type: 'integer' as const, description: '逻辑帧序号。' },
    observationOrdinal: { type: 'integer' as const, description: '同一帧内的观测序号。' },
    source: str('观测来源身份。'), channel: str('观测通道身份。'),
    clockDomain: str('样本所在时钟域。'), segment: str('样本的断段编号。'),
  },
};
const valueMode = { type: 'string' as const, enum: ['raw', 'decoded'], description: '源码原始值或协议解码值。' };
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
  register('sources', 'sources.list', '读取操作员已选择或当前型号登记的本地 SQLite 录制会话。', {
    directory: str('可选的当前型号登记目录。'),
    keyword: str('可选的录制名称或会话 ID 关键词。'),
    fromNs: str('仅列出与此接收时间下界相交的录制，十进制纳秒字符串。'),
    toNs: str('仅列出与此不含式时间上界相交的录制，十进制纳秒字符串。'),
    ...offsetPaging,
  });
  register('variables', 'variables.list', '读取指定 SQLite 录制的遥测参数目录和协议来源身份。', {
    sourceId: str('本地录制会话 ID。', true), keyword: str('可选的变量 ID、显示名称、单位或来源关键词。'),
    ...offsetPaging,
  });
  register('open', 'query.open', '建立一个只读历史查询并冻结 SQLite 录制边界。', {
    sourceIds: list('明确的录制会话 ID。'), variableIds: list('保持所需输出顺序的参数 ID。'),
    fromNs: str('包含的接收时间下界，Unix 纳秒十进制字符串。', true),
    toNs: str('排除的接收时间上界，Unix 纳秒十进制字符串。', true),
  });
  register('page', 'query.page', '按冻结结果读取一页历史数据。', {
    queryId, ...paging, sampling: { type: 'string', enum: ['raw', 'second'], description: '原始采样或每秒末次。' },
  });
  register('describe', 'query.describe', '读取已冻结查询的录制边界、变量、时间范围和行数计算状态。', { queryId });
  register('sample', 'query.sample', '按精确样本身份或目标纳秒，在冻结查询内读取真实历史样本。', {
    queryId, variableId: str('变量 ID，必须属于该查询。', true),
    sampleIdentity: identityObject,
    targetNs: str('查找目标时间附近的样本，Unix 纳秒十进制字符串。与 sampleIdentity 二选一。'),
    valueMode,
  });
  register('find_change', 'query.change', '从查询时间或上一条变化身份开始，查找某变量的下一次或上一次变化。', {
    queryId, variableId: str('变量 ID，必须属于该查询。', true),
    direction: { type: 'string' as const, enum: ['next', 'previous'], description: '搜索方向。' },
    anchorNs: str('起始接收时间，Unix 纳秒十进制字符串。'),
    anchorSample: identityObject,
    nextAnchor: identityObject,
    threshold: { type: 'number' as const, description: '可选数值变化阈值。' },
    valueMode,
  });
  register('statistics', 'query.statistics', '统计冻结查询中每个变量的有效样本、质量、数值均值及极值。', {
    queryId, variableIds: optionalList('可选变量 ID；省略时统计该查询全部变量。'), valueMode,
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
