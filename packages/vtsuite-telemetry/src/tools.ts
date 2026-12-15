import { defineTool, type ParameterSchemaSpec, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools';
import { runtimeErrorResult } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import type { TelemetryService, TelemetryProposal } from './service.js';
const string = (description: string, required = false) => ({ type: 'string' as const, description, ...(required ? { required: true as const } : {}) });
const integer = (description: string) => ({ type: 'integer' as const, description });
const object = (description: string) => ({ type: 'object' as const, additionalProperties: true, description });
const modelId = string('由真实 DSH 会话关联确定，可省略；不能指定其他型号。');
const protocolResourceId = string('当前型号上下文、用户提供或协议查询结果中的 Catalog 遥测协议资源 ID；已知时直接使用，无需再次列出。', true);
const paging = { offset: integer('分页偏移，默认 0。'), limit: integer('每页数量，建议 100，不超过 1000。') };
const references = { type: 'array' as const, items: { type: 'object' as const, additionalProperties: false, properties: { sourceId: string('协议集来源身份。', true), packetId: string('分包身份。', true), telemetryId: string('遥测身份。', true) } }, description: '明确的三元遥测身份数组。' };
const concurrentReads = new Set(['runtime_status', 'source_status', 'current_values', 'live_snapshot', 'current_samples']);
const decisions = new Set(['protocol_create', 'import_edit', 'protocol_set', 'protocol_edit_propose', 'page_create', 'page_update']);
export function createTelemetryTools(service: TelemetryService, approve?: (proposal: TelemetryProposal, execution: ToolRunContext) => Promise<boolean>): ToolDefinition[] {
  const tool = (name: string, description: string, parameters: ParameterSchemaSpec, method: string | ((args: Record<string, any>) => string)) => defineTool({
    name: 'vtsuite_tm_' + name,
    description: description + (decisions.has(name) || name === 'runtime_status' || name === 'protocol_edit_apply' ? ' ' + service.policy.guidance() : ''),
    parameters: { ...parameters, ...(decisions.has(name) ? { inferences: { type: 'array', description: 'VT 推断记录：每项 field、value、basis；询问模式中用户已确认的项标记 confirmed:true。无推断填 []。', items: { type: 'object', additionalProperties: true } } as const } : {}) },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    isConcurrencySafe: () => concurrentReads.has(name),
    async execute(args: Record<string, any>, execution: ToolRunContext) {
      try {
        execution.signal.throwIfAborted();
        if (name === 'protocol_edit_apply') return await service.applyAgentProposal(args, execution.agent?.id, execution.signal, p => approve ? approve(p, execution) : Promise.resolve(false));
        return await service.forAgent(typeof method === 'function' ? method(args) : method, args, execution.agent?.id, execution.signal);
      } catch (e) { return runtimeErrorResult(e, execution.signal); }
    },
  });
  const operation = (prefix: string, allowed: string[]) => (args: Record<string, any>) => { if (!allowed.includes(args.operation)) throw new RuntimeFailure('INVALID_ARGUMENT', '无效 operation。'); return prefix + args.operation; };
  return [
    tool('protocol_list', '分页列出当前型号登记的遥测协议及协议集。', { modelId, ...paging }, 'tm.protocol.list'),
    tool('library', '列出当前型号的遥测协议分类。资料登记和分类由型号库管理。', { modelId, operation: { type: 'string', required: true, enum: ['category.list'] } }, operation('tm.library.', ['category.list'])),
    tool('protocol_describe', '读取明确协议的实际版本、来源、分包和分页定义；用户明确要求打开用于接收或当前值时可 activate:true，通过同一 Native 服务激活。', { modelId, protocolResourceId, protocolSourceId: string('可选协议集内部来源，返回该来源局部分页。'), activate: { type: 'boolean', description: 'true 时明确打开并激活该协议；正在接收/记录时需先停止，不能隐式切换。' }, ...paging }, args => args.activate === true ? 'tm.protocol.open' : 'tm.protocol.describe'),
    tool('protocol_import', '识别当前型号的 JSON、XLSX、XML、LZP、XLS 或 DOCX 遥测协议并生成导入草稿、原始来源与分页问题列表；不会自动写回原文件。返回首批定义和draftId，其余按需import_page读取。', { modelId, resourceId: string('当前型号已登记的来源资源。', true), ...paging, issueOffset: integer('问题偏移。'), issueLimit: integer('问题页大小，最多200。') }, 'tm.protocol.import'),
    tool('import_page', '按需分页读取当前型号导入草稿定义、问题或原始表格，保留完整来源资料在Native。新导入替换旧草稿时会明确拒绝旧draftId。', { modelId, draftId: string('protocol_import返回的当前导入草稿ID。', true), operation: { type: 'string', enum: ['definitions', 'table'], description: '默认definitions读取定义和问题；table读取原始表格行。' }, ...paging, issueOffset: integer('问题偏移。'), issueLimit: integer('问题页大小，最多200。'), protocolSourceId: string('协议集内部来源ID。'), tableIndex: integer('原始表格索引，从0开始。'), rowOffset: integer('原始表格行偏移。'), rowLimit: integer('原始表格行页大小。') }, args => args.operation === 'table' ? 'tm.protocol.importTablePage' : 'tm.protocol.importPage'),
    tool('import_edit', '在保留来源表格/错误语义的同一Native导入草稿内重映射、重新校验或确认保存。确认仅新建用户指定文件，不能覆盖既有协议；未解决来源错误不能通过只改规范JSON绕过。未修改时省略protocol/changes，局部修改优先changes，无需取回全协议。', { modelId, draftId: string('当前导入草稿ID。', true), operation: { type: 'string', required: true, enum: ['remap', 'validate', 'confirm'] }, changes: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '当前草稿内局部index/definition修改，删除用null，插入用insert:true。' }, protocol: object('可选用户明确修正的完整规范候选定义；不能将导入首页当作完整协议。'), tableIndex: integer('重映射表格索引。'), fieldToColumn: object('字段名到原始表格列索引的明确映射。'), saveTo: object('确认保存的新文件目标sourceId/relativePath。'), ...paging, issueOffset: integer('问题偏移。'), issueLimit: integer('问题页大小。') }, args => { const names: Record<string, string> = { remap: 'Remap', validate: 'Validate', confirm: 'Confirm' }; if (!names[args.operation]) throw new RuntimeFailure('INVALID_ARGUMENT', '无效导入编辑操作。'); return 'tm.protocol.import' + names[args.operation]; }),
    tool('protocol_create', '新建正式遥测 JSON，原生校验失败则不保存。缺项处理遵循当前 VT 模式。', { modelId, protocol: object('规范遥测协议模型。'), saveTo: object('当前型号已登记目录的 sourceId 与 relativePath。') }, 'tm.protocol.create'),
    tool('protocol_export', '按文件扩展名导出遥测协议。完整协议集请用 JSON，单独来源可指定 protocolSourceId。', { modelId, protocolResourceId, protocolSourceId: string('协议集内部来源 ID。'), packetId: string('可选分包 ID。'), exportByteDelta: integer('相对当前 JSON 的位置偏移，按整数字节增减。默认 0，范围 −65535 至 65535。'), exportEdsByteOffset: integer('仅供旧调用兼容，按原始 EDS 绝对偏置计算。不能与 exportByteDelta 同时指定。'), xmlFormat: { type: 'string', enum: ['telemetryProtocol'], description: 'XML 默认使用协议1127格式，兼容旧版时填写 telemetryProtocol。' }, saveTo: object('目标 sourceId 与 relativePath，文件名支持 .json、.xlsx、.xml、.xls、.docx。'), overwrite: { type: 'boolean', description: '仅用户明确要求覆盖时填写 true。' } }, 'tm.protocol.export'),
    tool('protocol_set', '管理真实 Protocol Set 内嵌来源；保存后不依赖原始来源文件。修改已有协议集会返回正式校验的持久草稿，通过 protocol_edit_apply 审核应用。', { modelId, protocolResourceId: string('已有协议集资源 ID；create 时可省略。'), operation: { type: 'string', required: true, enum: ['create', 'add', 'remove', 'rename', 'channel', 'replace', 'reimport', 'exportSource'] }, source: object('明确的来源协议定义和配置。'), protocolSourceId: string('协议集内部来源 ID，不是 Catalog 来源。'), sourceResourceId: string('当前型号登记的待加入协议资源。'), name: string('来源名称。'), channel: string('Protocol Set 路由通道 onboard、dynamics 或 unbound；接收配置主通道另用 telemetry。'), saveTo: object('目标目录 sourceId 与 relativePath。'), version: string('当前协议集版本。') }, operation('tm.protocolSet.', ['create', 'add', 'remove', 'rename', 'channel', 'replace', 'reimport', 'exportSource'])),
    tool('telemetry_search', '在指定协议内按 ID、名称、变量、来源及分包分页搜索，不重建解码器。', { modelId, protocolResourceId, query: string('搜索词。'), sourceId: string('协议集内部来源筛选。'), packetId: string('分包筛选。'), ...paging }, 'tm.telemetry.search'),
    tool('telemetry_describe', '读取明确三元身份遥测的精确定义。', { modelId, protocolResourceId, reference: object('sourceId、packetId、telemetryId。') }, 'tm.telemetry.describe'),
    tool('live_snapshot', '一次读取当前型号的接收状态、已加载协议和指定遥测 ID 的最新值。直接使用已知遥测 ID；同名时返回候选三元身份。', { modelId, variableIds: { type: 'array', items: { type: 'string' }, description: '可选，至多 100 个明确的遥测 ID；省略时只读接收状态。' } }, 'tm.live.snapshot'),
    tool('current_values', '批量读取最新真实遥测值，包含三元身份、质量、原始/工程/枚举值、精确时间、协议版本和更新序列。hasData:false 不能解释为 0；UInt64 用字符串保留精度。', { modelId, protocolResourceId, references }, 'tm.telemetry.values'),
    tool('current_samples', '按批次增量读取有界实时样本缓冲，保留纳秒时间、UInt64 字符串、来源通道及数据质量；cursor 可能返回 gap，不能把 gap 连接成连续曲线。', { modelId, protocolResourceId, cursor: string('上次返回的 opaque nextCursor。'), epoch: string('上次 snapshotId，用于识别 Runtime 重启。'), references: { ...references, description: '三元遥测身份筛选。传空数组读取完整批次。' }, limit: integer('整批数量，最多 128。') }, 'tm.samples.read'),
    tool('decode', '用同一 Native TM Core 离线解码明确 HEX 或报文资源。默认不更新 live 当前值。', { modelId, protocolResourceId, hex: string('待解码 HEX，与 packetResourceId 二选一。'), packetResourceId: string('当前型号已登记的原始报文资源，与 hex 二选一。'), channel: string('接收通道 telemetry/dynamics。') }, 'tm.decode'),
    tool('source_status', '查询当前型号接收会话、端口、收包/解码/丢弃/拒绝计数与实际错误。', { modelId }, 'tm.source.status'),
    tool('source_configurations', '查询或保存当前型号的 UDP 接收通道和协议集来源绑定。', { modelId, operation: { type: 'string', required: true, enum: ['list', 'configure', 'remove'] }, configuration: object('id/name/protocolResourceId/listenAddress/port/multicastGroup/interfaceName/shareAddress/enabled/protocolSourceIds。protocolSourceIds 必须属于已选协议集。'), configurationId: string('配置 ID。'), expectedRevision: string('list 返回的配置版本；首次为空字符串。') }, operation('tm.source.', ['list', 'configure', 'remove'])),
    tool('source_control', '按当前型号已保存的通道配置开始或停止指定 UDP 接收。', { modelId, operation: { type: 'string', required: true, enum: ['start', 'stop'] }, configurationId: string('已授权接收配置 ID。', true), protocolResourceId: string('接收解码协议集资源 ID。') }, operation('tm.source.', ['start', 'stop'])),
    tool('source_failed_capture', '捕获指定接收通道下一条含未解码逻辑帧的数据报。文件保存完整 UDP 数据报，并返回失败切片诊断。', { modelId, configurationId: string('运行中的接收通道 ID。', true), saveTo: object('当前型号登记目录 sourceId 与相对路径。'), overwrite: { type: 'boolean', description: '仅用户明确要求覆盖时填写 true。' } }, 'tm.source.captureNextRejected'),
    tool('source_capture_status', '读取失败报文一次性捕获请求状态。', { modelId, captureId: string('失败报文捕获 ID。', true) }, 'tm.source.captureStatus'),
    tool('source_capture_cancel', '取消等待中的失败报文捕获。', { modelId, captureId: string('失败报文捕获 ID。', true) }, 'tm.source.captureCancel'),
    tool('page_list', '列出 UI 和 Agent 共用的当前型号临时页面及已保存页面。', { modelId }, 'tm.page.list'),
    tool('page_create', '用稳定三元引用创建临时遥测页面，UI 同步可见。', { modelId, name: string('页面名称。', true), references, layout: object('页面布局及显示设置。'), protocolResourceId: string('关联协议资源 ID。') }, 'tm.page.create'),
    tool('page_update', '更新页面名称、遥测引用、布局或顺序；版本冲突不覆盖。', { modelId, pageId: string('页面 ID。', true), expectedRevision: string('当前页面 revision。', true), name: string('新名称。'), references, layout: object('页面布局。'), order: integer('页面顺序。') }, 'tm.page.update'),
    tool('page_save', '将临时页面保存到当前型号受管资源，重启后可恢复。', { modelId, pageId: string('页面 ID。', true), expectedRevision: string('当前页面 revision。', true) }, 'tm.page.save'),
    tool('page_save_to_protocol_set', '将页面按 VTM 正式 views 语义写入指定协议集。返回待审核持久草稿，经 protocol_edit_apply 应用后保存，引用保留来源、分包及遥测三元身份。', { modelId, pageId: string('页面 ID。', true), expectedRevision: string('当前页面 revision。', true), protocolResourceId, expectedVersion: string('当前协议集版本。', true) }, 'tm.page.saveToProtocolSet'),
    tool('protocol_edit_propose', '对明确协议和版本生成持久化草稿、逐项差异并调用正式 Native 校验，不写原协议。changes 使用当前稳定 index 和完整 definition，删除为 null，插入用insert:true，新增 index==当前长度；保持未改字段。', { modelId, protocolResourceId, protocolSourceId: string('协议集内部来源ID；编辑来源时必填。'), expectedVersion: string('已读取的实际协议版本。', true), changes: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } }, metadata: object('明确的协议元信息修改。') }, 'agent.protocol.propose'),
    tool('protocol_edit_review', '分页读取当前型号持久化草稿的差异与校验结果，每页最多100项。', { modelId, draftId: string('草稿 ID。', true), ...paging }, 'agent.protocol.review'),
    tool('protocol_edit_apply', '按 VT 设置应用已校验遥测草稿：询问模式保留人工确认，自动推理可直接应用用户已请求的修改；版本变化则停止并保留草稿。', { modelId, draftId: string('草稿 ID。', true), expectedVersion: string('草稿固定版本。', true) }, 'agent.protocol.apply'),
    tool('runtime_status', '查询当前型号 TM Core 状态，不启动旧 VTM 或额外 MCP 服务。', { modelId }, 'tm.runtime.status'),
  ];
}
