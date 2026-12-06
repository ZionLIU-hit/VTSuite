import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type ParameterSchemaSpec, type ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { runtimeErrorResult } from '../../vtsuite-runtime-host/src/access.js';
import type {} from '../../vtsuite-runtime-host/src/index.js';
import type { SessionController } from '@deepseek-ai/dsh-api-session-controller';
import { historyRemote } from './remote.js';
import { MalformedAgentRecovery, type AgentRecoveryContext } from './malformed-agent-recovery.js';
import { HistoryService, type HistoryRecord, type TelemetryAgentService } from './service.js';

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
const optionalInteger = (description: string) => ({ type: 'integer' as const, description });
const optionalObjectList = (description: string, properties: ParameterSchemaSpec) => ({
  type: 'array' as const, description,
  items: { type: 'object' as const, additionalProperties: true as const, properties },
});
const asRecord = (value: unknown): HistoryRecord | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as HistoryRecord : undefined;

function selectedFields(value: unknown, keys: readonly string[]) {
  const record = asRecord(value);
  if (!record) return value;
  return Object.fromEntries(keys.filter(key => Object.hasOwn(record, key)).map(key => [key, record[key]]));
}

function compactSampleIdentity(value: unknown) {
  const identity = asRecord(value);
  if (!identity) return value;
  const result = selectedFields(identity, ['sessionId', 'recordingId', 'telemetryId', 'timeNs', 'sequence',
    'logicalFrame', 'observationOrdinal', 'source', 'channel', 'clockDomain', 'segment']) as HistoryRecord;
  if (result.sessionId && result.sessionId === result.recordingId) delete result.recordingId;
  return result;
}

function compactInvestigationSample(value: unknown) {
  const sample = asRecord(value);
  if (!sample) return value;
  const repeatedIdentityFields = new Set(['sampleIdentity', 'record_file', 'session', 'source', 'channel',
    'clock_domain', 'time_segment', 'sequence', 'logical_frame', 'observation_ordinal', 'receive_ns', 'time_ns']);
  return Object.fromEntries(Object.entries(sample).filter(([key, field]) =>
    !repeatedIdentityFields.has(key) && (field === null || ['string', 'number', 'boolean'].includes(typeof field))));
}

function compactInvestigationExtreme(value: unknown) {
  const extreme = asRecord(value);
  if (!extreme) return value;
  const sample = asRecord(extreme.sample);
  const identity = sample?.sampleIdentity ?? extreme.sampleIdentity;
  return {
    kind: extreme.kind, value: extreme.value,
    sampleIdentity: compactSampleIdentity(identity),
    ...(sample ? { sample: compactInvestigationSample(sample) } : {}),
    ...(typeof extreme.packetHex === 'string' ? { packetHex: extreme.packetHex } : {}),
    ...(extreme.packetByteCount !== undefined ? { packetByteCount: extreme.packetByteCount } : {}),
    ...(extreme.packetByteLength !== undefined ? { packetByteLength: extreme.packetByteLength } : {}),
  };
}

function compactInvestigationInterval(value: unknown) {
  const interval = asRecord(value);
  if (!interval) return value;
  const result: HistoryRecord = {};
  for (const [key, field] of Object.entries(interval)) {
    if (key.endsWith('SampleIdentity')) result[key] = compactSampleIdentity(field);
    else result[key] = field;
  }
  return result;
}

function compactFrozenQuery(value: unknown, fromNs: unknown, sourceId: unknown, variableIds: unknown) {
  const frozenQuery = asRecord(value);
  if (!frozenQuery) return value;
  const result = selectedFields(frozenQuery, ['status', 'state', 'lastIncludedNs', 'totalRows', 'totalRowsKnown',
    'hasSamples', 'timeBasis', 'sampling', 'frozenBounds', 'columns', 'valueModes']) as HistoryRecord;
  if (Array.isArray(frozenQuery.frozenBounds)) result.frozenBounds = frozenQuery.frozenBounds.map(value => {
    const bound = selectedFields(value, ['recordingId', 'fromNs', 'lastSampleNs', 'upperSequence']) as HistoryRecord;
    if (bound.fromNs === fromNs) delete bound.fromNs;
    if (Array.isArray(frozenQuery.sourceIds) && frozenQuery.sourceIds.length === 1 && bound.recordingId === sourceId)
      delete bound.recordingId;
    return bound;
  });
  if (Array.isArray(frozenQuery.columns)) result.columns = frozenQuery.columns.map(value => {
    const column = selectedFields(value, ['id', 'telemetryId', 'name', 'unit', 'type', 'group', 'packetId']) as HistoryRecord;
    if (column.id && column.telemetryId === column.id) delete column.telemetryId;
    return column;
  });
  if (Array.isArray(frozenQuery.valueModes)) result.valueModes = frozenQuery.valueModes.map(value => {
    const mode = selectedFields(value, ['variableId', 'default', 'supported']) as HistoryRecord;
    if (Array.isArray(variableIds) && variableIds.length === 1 && variableIds[0] === mode.variableId) delete mode.variableId;
    return mode;
  });
  return result;
}

function compactInvestigationReceipt(value: unknown) {
  const receipt = asRecord(value);
  if (!receipt || typeof receipt.queryId !== 'string') return value;
  const recording = asRecord(receipt.recording);
  const statistics = asRecord(receipt.statistics);
  return {
    status: receipt.status, queryId: receipt.queryId, sourceId: receipt.sourceId,
    fromNs: receipt.fromNs, toNs: receipt.toNs, variableIds: receipt.variableIds,
    ...(recording ? { recording: selectedFields(recording, ['displayName', 'minReceiveNs', 'maxReceiveNs']) } : {}),
    frozenQuery: compactFrozenQuery(receipt.frozenQuery, receipt.fromNs, receipt.sourceId, receipt.variableIds),
    localTimesByNs: receipt.localTimesByNs, focusVariableId: receipt.focusVariableId,
    statistics: statistics ? selectedFields(statistics, ['variableId', 'sampleCount', 'validCount', 'invalidCount', 'numericCount', 'mean']) : receipt.statistics,
    extremes: Array.isArray(receipt.extremes) ? receipt.extremes.map(compactInvestigationExtreme) : receipt.extremes,
    intervals: Array.isArray(receipt.intervals) ? receipt.intervals.map(compactInvestigationInterval) : receipt.intervals,
    intervalsHaveMore: receipt.intervalsHaveMore,
    ...(receipt.intervalsHaveMore === true ? { nextIntervalCursor: receipt.nextIntervalCursor ?? null } : {}),
    plot: selectedFields(receipt.plot, ['status', 'requestId', 'plotType', 'variableIds', 'code', 'message']),
    replay: selectedFields(receipt.replay, ['status', 'replayId', 'open', 'positioned', 'currentNs', 'code', 'message']),
    completedSteps: receipt.completedSteps, errors: receipt.errors,
  };
}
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
const valueMode = { type: 'string' as const, enum: ['raw', 'decoded'], description: '原始值或协议解码值。' };
function registerTools(ctx: Context, service: HistoryService) {
  const register = (suffix: string, operation: string, description: string, parameters: ParameterSchemaSpec) => {
    const isInvestigation = suffix === 'investigate';
    const shared = { name: 'vtsuite_history_' + suffix, description, parameters: { modelId, ...parameters } };
    const execute = async (args: HistoryRecord, execution: ToolRunContext) => {
      try { return JSON.parse(JSON.stringify(await service.forAgent(operation, args, execution.agent?.id, execution.signal))); }
      catch (error) { return JSON.parse(JSON.stringify(runtimeErrorResult(error, execution.signal))); }
    };
    const definition = isInvestigation
      ? defineTool({
        ...shared,
        output: {
          schema: { type: 'json' as const },
          render: (_args, value) => [{ type: 'text' as const, text: JSON.stringify(compactInvestigationReceipt(value)) }],
          presentationMeta: (_args, value) => value,
        },
        presentResult: (_args, result) => result.meta === undefined
          ? undefined : { card: 'generic' as const, title: '历史取证完整回执', content: [{ type: 'text' as const, text: JSON.stringify(result.meta) }] },
        execute,
      })
      : defineTool({
        ...shared,
        output: { schema: { type: 'json' as const }, render: (_args, value) => [{ type: 'text' as const, text: JSON.stringify(value) }] },
        execute,
      });
    ctx.tools.register(definition);
  };
  register('sources', 'sources.list', '独立浏览录制目录时使用；已有唯一 session ID 直接调用 investigate。', {
    directory: str('可选的当前型号登记目录。'),
    keyword: str('可选的录制名称或会话 ID 关键词。'),
    fromNs: str('仅列出与此接收时间下界相交的录制，十进制纳秒字符串。'),
    toNs: str('仅列出与此不含式时间上界相交的录制，十进制纳秒字符串。'),
    ...offsetPaging,
  });
  register('variables', 'variables.list', '独立搜索或消歧变量 ID 时使用；已有变量 ID 直接调用 investigate。', {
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
  register('describe', 'query.describe', '读取查询的最新冻结元数据；investigate 已返回同 Q 快照，仅在用户询问最新计数或补查独立查询时调用。', { queryId });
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
  register('find_intervals', 'query.intervals', '查找冻结查询中满足条件且持续时间达标的连续区间，并返回边界样本身份。', {
    queryId, variableId: str('要检查的变量 ID，必须属于该查询。', true),
    valueMode,
    condition: {
      type: 'object' as const, required: true as const, additionalProperties: false as const,
      properties: {
        kind: { type: 'string' as const, enum: ['numeric', 'state'], required: true as const, description: 'numeric 为数值比较，state 为状态精确匹配。' },
        operator: { type: 'string' as const, enum: ['lt', 'lte', 'eq', 'gte', 'gt'], required: true as const, description: '数值比较运算符；状态条件只支持 eq。' },
        value: str('十进制阈值或精确状态代码/枚举标签。', true),
      },
    },
    minDurationNs: str('最短持续时间，非负十进制纳秒字符串。', true),
    limit: optionalInteger('结果页大小，1 至 200，默认 100。'),
    afterCursor: identityObject,
  });
  const plotProperties = {
    plotType: { type: 'string' as const, enum: ['time', 'step', 'xy', 'xyz'], required: true as const,
      description: 'time、step、xy 或 xyz。' },
    variableIds: optionalList('子范围绘图变量，默认当前查询全部变量。'),
    fromNs: str('可选绘图接收时间起点，包含。'), toNs: str('可选绘图接收时间终点，不包含。'),
    pixelWidth: optionalInteger('绘图预算宽度，240 至 2000 像素，默认 1200。'),
    valueMode,
    xTelemetryId: str('XY 的 X 轴变量，默认变量列表第一项。'),
    yTelemetryIds: optionalList('XY 的一个或多个 Y 轴变量。'),
    toleranceNs: str('XY/XYZ 最近配对容差，十进制纳秒字符串，默认 0。'),
    trajectories: optionalObjectList('XYZ 自定义轨迹。省略时使用变量列表前三项作为一条轨迹。', {
      id: str('轨迹显示身份。'), xTelemetryId: str('X 轴变量。', true),
      yTelemetryId: str('Y 轴变量。', true), zTelemetryId: str('Z 轴变量。', true),
      xValueMode: valueMode, yValueMode: valueMode,
      zValueMode: valueMode, toleranceNs: str('轨迹配对容差纳秒。'),
    }),
  };
  register('plot', 'query.plot', '在当前冻结查询内计算真实绘图的有界摘要，不返回大批代表点。', {
    queryId, ...plotProperties,
  });
  register('open_plot', 'query.open_plot', '请求型号历史工作区用当前冻结查询打开并显示指定图形，等待实际绘制确认。', {
    queryId, ...plotProperties,
    capturePng: { type: 'boolean' as const, description: '成功绘制后由当前型号 UI 捕获 PNG，供后续历史报告引用。' },
  });
  register('export', 'query.export', '从当前冻结查询导出 CSV/XLSX，可选择列、半开时间子范围和每秒末次采样。文件仅写入当前型号的历史查询目录或当前 Profile 的历史导出目录。', {
    queryId,
    format: { type: 'string' as const, enum: ['csv', 'xlsx'], required: true as const, description: '导出文件类型。' },
    filename: str('可选文件名，不含目录。目标文件已存在时默认拒绝覆盖。'),
    fromNs: str('可选半开子范围起点。与 toNs 同时指定。'),
    toNs: str('可选半开子范围终点。与 fromNs 同时指定。'),
    variableIds: optionalList('可选导出列变量；省略时使用全部冻结查询变量。'),
    sampling: { type: 'string' as const, enum: ['raw', 'second'], description: '原始记录或每 UTC 秒末次观测，默认 raw。' },
    valueMode: { type: 'string' as const, enum: ['raw', 'engineering', 'both'], description: '导出源码值、工程值或两者，默认 engineering。' },
    replaceExisting: { type: 'boolean' as const, description: '明确确认覆盖同名普通文件。默认 false。' },
  });
  register('packet', 'query.packet', '按查询结果行的归档会话与物理序号读取原始报文。', {
    queryId, sessionId: str('行所属会话或归档。', true), sequence: str('物理包序号十进制字符串。', true),
  });
  register('close', 'query.close', '关闭已读取完成的历史查询结果。', { queryId });
  register('replay_open', 'agent.replay.open', '请求当前型号历史 UI 打开此冻结查询的回放，并等待回放面板实际显示起点。', {
    queryId,
  });
  register('replay_seek', 'agent.replay.seek', '请求当前型号历史 UI 在已打开的独立回放会话中定位，并等待 UI 显示定位结果。', {
    queryId, replayId: str('由历史回放开始操作返回、且属于此冻结查询的独立回放 ID。', true),
    targetNs: str('定位目标接收时间，Unix 纳秒十进制字符串。', true),
    timelineId: str('可选回放时间线 ID。'),
    mode: { type: 'string' as const, enum: ['jump', 'forward', 'backward'], description: '定位方式，默认 jump。' },
  });
  register('replay_close', 'agent.replay.close', '请求当前型号历史 UI 退出回放、恢复实时遥测，再等待 Native 会话关闭确认。', {
    queryId, replayId: str('由历史回放开始操作返回、且属于此冻结查询的独立回放 ID。', true),
  });
  register('report', 'query.report.agent', '从已冻结历史查询生成 DOCX 报告，可引用此前成功显示并捕获的历史图窗。', {
    queryId,
    filename: str('可选 DOCX 文件名，不含目录；文件写入当前型号的历史查询目录或当前 Profile 的历史导出目录。'),
    title: str('可选报告标题；指定模板时使用模板标题。'),
    templateId: str('可选当前型号已保存报告模板 ID。'),
    fromNs: str('可选报告数据范围起点，包含。与 toNs 同时指定。'),
    toNs: str('可选报告数据范围终点，不包含。与 fromNs 同时指定。'),
    variableIds: optionalList('可选 DOCX 数据列变量；省略时使用全部冻结查询变量。'),
    sampling: { type: 'string' as const, enum: ['raw', 'second'], description: '原始记录或每 UTC 秒末次观测，默认 raw。' },
    valueMode: { type: 'string' as const, enum: ['raw', 'engineering', 'both'], description: '报告源码值、工程值或两者，默认 engineering。' },
    figureRequestIds: optionalList('可选图形 requestId，必须来自此冻结查询中成功显示且 Host 捕获 PNG 的 open_plot。'),
    replaceExisting: { type: 'boolean' as const, description: '明确确认覆盖同名普通文件。默认 false。' },
  });
  const intervalCondition = {
    type: 'object' as const, additionalProperties: false as const,
    description: '条件区间：数值阈值或状态标签。',
    properties: {
      kind: { type: 'string' as const, enum: ['numeric', 'state'] },
      operator: { type: 'string' as const, enum: ['lt', 'lte', 'eq', 'gte', 'gt'] },
      value: str('数值阈值或状态代码/枚举标签。'),
    },
  };
  register('investigate', 'query.investigate',
    '已知录制 session ID 和变量 ID 时直接用此入口，建立或续办同一只读冻结 query 并返回取证结果与 frozenQuery。默认只读；用户明确要求开图或回放时才设 openPlot/startReplay=true。回执含 queryId、统计、样本/原包、全部区间、图与回放定位；错误保留已完成步骤，可用同 Q 续办。', {
      queryId: str('续跑同一冻结查询时传入；新调查时省略。'),
      sourceId: str('录制 session ID。新查询必填；直接传已知 ID，范围限于所选或型号登记目录。'),
      recordingKeyword: str('sourceId 省略时的唯一录制关键词。'),
      directory: str('可选所选或型号登记目录。'),
      variableIds: optionalList('冻结变量 ID；省略时只查 focusVariableId。'),
      focusVariableId: str('分析变量 ID；默认查询变量第一项。'),
      fromNs: str('包含式起点；默认录制首样本。'),
      toNs: str('排除式终点；默认录制末样本加 1 ns。'),
      valueMode: { ...valueMode, default: 'raw' },
      sampleAt: { type: 'string' as const, enum: ['none', 'minimum', 'maximum', 'both'], description: '精查的极值样本；默认 none。', default: 'none' },
      packetAt: { type: 'string' as const, enum: ['none', 'minimum', 'maximum', 'both'], description: '读取完整原包 HEX；默认 none。', default: 'none' },
      intervalCondition,
      minDurationNs: { ...str('区间最短持续纳秒。', false), default: '0' },
      intervalLimit: { ...optionalInteger('区间上限 1–10000；默认 2000，超限同 Q 续查。'), default: 2000 },
      openPlot: { type: 'boolean' as const, description: '用户明确要求开图时设 true。', default: false },
      startReplay: { type: 'boolean' as const, description: '用户明确要求回放时设 true。', default: false },
      replayTargetNs: str('暂停定位时间；默认首个匹配区间边界或最小样本。'),
      plotType: { type: 'string' as const, enum: ['time', 'step', 'xy', 'xyz'], description: '图形类型。', default: 'time' },
      plotVariableIds: optionalList('绘图变量；默认仅焦点变量。'),
      pixelWidth: { ...optionalInteger('绘图宽度像素。'), default: 1200 },
      xTelemetryId: str('XY 的 X 轴变量。'), yTelemetryIds: optionalList('XY 的 Y 轴变量。'),
      toleranceNs: str('XY/XYZ 配对容差纳秒。'),
      capturePng: { type: 'boolean' as const, description: '捕获 DOCX 图像。', default: true },
      trajectories: optionalObjectList('XYZ 轨迹。', {
        id: str('轨迹 ID。'), xTelemetryId: str('X 轴变量。', true), yTelemetryId: str('Y 轴变量。', true),
        zTelemetryId: str('Z 轴变量。', true), toleranceNs: str('配对容差纳秒。'),
        xValueMode: valueMode, yValueMode: valueMode, zValueMode: valueMode,
      }),
      readOnlyOnly: { type: 'boolean' as const, description: '恢复时仅续跑只读步骤。', default: false },
    });
  register('finish', 'query.finish',
    '完成同一冻结查询的回放退出与报告收尾。自动使用该 queryId 专属 replayId 和图形 requestId，退出回放后读取当前实时值，再写 DOCX 并返回最终文件路径/大小/行数；默认保留冻结查询，不需要重复查询或用 shell 查找文件。', {
      queryId,
      filename: str('可选 DOCX 文件名，不含目录；默认按 queryId 生成。'),
      title: str('可选报告标题。'),
      variableIds: optionalList('可选报告变量，默认使用已捕获图中的同一变量集。'),
      liveVariableIds: optionalList('回放退出后要核对最新实时值的变量，默认焦点变量。'),
      figureRequestId: str('仅当调查不是由 vtsuite_history_investigate 开始时传入；必须是此 queryId 下成功捕获的图。'),
      valueMode: { type: 'string' as const, enum: ['raw', 'engineering', 'both'] },
      templateId: str('可选型号已保存报告模板 ID。'),
    });
}

export function apply(ctx: Context) {
  let telemetry: TelemetryAgentService | undefined;
  try {
    const candidate = ctx.get('vtsuiteTelemetry') as TelemetryAgentService;
    if (candidate && typeof candidate.forAgent === 'function') telemetry = candidate;
  } catch { /* Telemetry can be disabled independently. */ }
  const service = new HistoryService(ctx.vtsuiteRuntime, ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>, telemetry);
  if (typeof ctx.inject === 'function') {
    ctx.inject(['vtsuiteTelemetry'], injected => {
      const candidate = (injected as unknown as { vtsuiteTelemetry?: TelemetryAgentService }).vtsuiteTelemetry;
      service.setTelemetryAgentService(candidate && typeof candidate.forAgent === 'function' ? candidate : undefined);
      return () => service.setTelemetryAgentService(undefined);
    });
    ctx.inject(['sessionController'], injected => {
      const sessionController = (injected as unknown as { sessionController?: SessionController }).sessionController;
      if (!sessionController) return () => {};
      const recovery = new MalformedAgentRecovery(sessionController, async (input, signal) =>
        await service.getInvestigationRecoveryContext(input, signal) as AgentRecoveryContext | undefined);
      // A model-generated continuation may only read its original frozen result.
      // All ordinary user turns stay in the existing DSH approval chain.
      injected.on('tools/pre-execute', async (execution, next) => {
        const reason = recovery.toolDenial(execution.agent?.id, execution.name, execution.arguments);
        return reason ? { kind: 'deny', reason } : next();
      });
      service.setMalformedRecoveryCoordinator(recovery);
      return () => {
        service.setMalformedRecoveryCoordinator(undefined);
        recovery.dispose();
      };
    });
  }
  ctx.provide('vtsuiteHistoryService', service);
  ctx.effect(() => () => service.dispose());
  ctx.plugin(HistoryGateway);
  registerTools(ctx, service);
}

declare module '@deepseek-ai/cordis' { interface Context { vtsuiteHistoryService: HistoryService } }
