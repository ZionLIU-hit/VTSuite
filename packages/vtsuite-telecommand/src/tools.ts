import { defineTool, type ParameterSchemaSpec, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { ProtocolProposal } from './agent-workflows.js';
import type { TelecommandService } from './service.js';
import { runtimeErrorResult } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
const string = (description: string, required = false) => ({ type: 'string' as const, description, ...(required ? { required: true as const } : {}) });
const integer = (description: string) => ({ type: 'integer' as const, description });
const modelId = string('可省略；由真实 Session/Workspace 关联确定。不能指定其他型号。');
const protocolResourceId = string('当前型号上下文、用户提供或先前查询结果中的协议 resourceId；已知时直接使用，无需再次列出。不能用绝对路径代替。', true);
const commandId = string('该协议中的稳定 command_id。', true);
const resourceId = string('当前型号登记 BIN 的 resourceId。', true);
const parameters = { type: 'object' as const, additionalProperties: true, description: '以协议字段名称为键的业务参数；编码、范围、枚举和校验由 Native Core 处理。' };
const command = { modelId, protocolResourceId, commandId, parameters };
const saveTo = { type: 'object' as const, description: '可选命名保存位置，使用当前型号已登记目录；不覆盖同名文件。', additionalProperties: false, properties: { sourceId: { type: 'string' as const }, relativePath: { type: 'string' as const }, protocolVersion: { type: 'string' as const } } };
const paging = { offset: integer('分页偏移，默认 0。'), limit: integer('每页返回数量，通常 1–100。') };
export type ProposalApproval = (proposal: ProtocolProposal, execution: ToolRunContext) => Promise<boolean>;
const concurrentReads = new Set(['runtime_status', 'event_query', 'event_describe', 'send_status']);
export function createTelecommandTools(service: TelecommandService, approveProposal?: ProposalApproval): ToolDefinition[] {
  const decisions = new Set(['command_preview', 'command_generate', 'memory_preview', 'memory_generate', 'command_prepare_by_name', 'protocol_edit_propose', 'bin_metadata', 'send_prepare']);
  const tool = (name: string, description: string, schema: ParameterSchemaSpec, method: string | ((args: Record<string, unknown>) => string)) => defineTool({
    name: 'vtsuite_tc_' + name, description: description + (decisions.has(name) || name === 'runtime_status' || name === 'protocol_edit_apply' ? ' ' + service.policy.guidance() : ''), parameters: { ...schema, ...(decisions.has(name) ? { inferences: { type: 'array', description: 'VT 推断记录：每项 field、value、basis；询问模式中用户已确认的项标记 confirmed:true。无推断填 []。', items: { type: 'object', additionalProperties: true } } as const } : {}) },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    isConcurrencySafe: () => concurrentReads.has(name),
    async execute(args: Record<string, any>, exec: ToolRunContext) {
      try {
        exec.signal.throwIfAborted();
        if (name === 'protocol_edit_apply') return JSON.parse(JSON.stringify(await service.applyAgentProposal(args, exec.agent?.id, exec.signal, proposal => approveProposal ? approveProposal(proposal, exec) : Promise.resolve(false))));
        if (name === 'memory_preview' && !args.addresses && !args.firmwareResourceId) throw new RuntimeFailure('FIRMWARE_REQUIRED', '按符号操作必须明确指定 firmwareResourceId，不使用 UI 选择状态。');
        const operation = typeof method === 'function' ? method(args) : method;
        return JSON.parse(JSON.stringify(await service.forAgent(operation, args, exec.agent?.id, exec.signal)));
      } catch (error) { return JSON.parse(JSON.stringify(runtimeErrorResult(error, exec.signal))); }
    },
  });
  return [
    tool('protocol_list', '列出当前真实型号登记的 XML/JSON 候选资源及解析状态。按需查询元数据，不批量解析协议。', { modelId, sourceId: string('可选当前型号来源 ID。'), ...paging }, 'tc.protocol.list'),
    tool('protocol_describe', '解析并描述明确指定的型号协议，返回内容版本、分类、指令数量及真实导入警告。外部修改后可显式 reload，随后重新预览。', { modelId, protocolResourceId, reload: { type: 'boolean', description: 'true 时显式重新打开并解析当前磁盘协议，旧预览需重新生成。' } }, args => args.reload ? 'tc.protocol.open' : 'tc.protocol.describe'),
    tool('command_search', '在明确协议中按名称或 ID 检索指令及分类，不依赖 UI 当前协议。', { modelId, protocolResourceId, query: string('指令名称/ID 搜索词，可为空。'), category: string('可选协议分类。'), ...paging }, 'tc.command.search'),
    tool('command_describe', '读取指定指令定义和字段，支持字段分页；返回完整字段数量及真实协议版本。', { modelId, protocolResourceId, commandId, fieldOffset: integer('字段偏移，默认 0。'), fieldLimit: integer('字段数量 1–1000，默认 200。') }, 'tc.command.describe'),
    tool('command_preview', '只校验和预览真实 Native 编码，不保存或发送。返回实际 HEX、字节数、payloadHash、校验和字段范围；长报文按范围返回。', { ...command, targetType: string('仅供旧调用兼容。'), byteOffset: integer('HEX 字节偏移，默认 0。'), byteLength: integer('HEX 范围长度 1–16384，默认 4096。') }, 'tc.command.preview'),
    tool('command_generate', '校验并生成独立 BIN 产物，登记到现有综合库并加入 BIN 工作集。绝不发送。', { ...command, targetType: string('仅供旧调用兼容。'), saveTo }, 'tc.command.generate'),
    tool('bin_list', '列出当前型号已登记 BIN 的轻量元数据，同时标记是否已打开。不会读取全部 payload 或逐文件计算 SHA。', { modelId, sourceId: string('可选当前型号来源 ID。'), query: string('可选文件名过滤。'), ...paging }, 'tc.bin.list'),
    tool('bin_describe', '描述指定 BIN 的当前文件信息、发送目标和内容语义；未 verify 的列表状态不能当作完整性通过。', { modelId, resourceId }, 'tc.bin.describe'),
    tool('bin_read', '按范围读取当前磁盘 BIN 字节并返回 HEX，不使用 UI 缓存。可提供先前 verify 的 expectedVersion 拒绝外部变化。', { modelId, resourceId, offset: integer('字节偏移，默认 0。'), length: integer('读取字节数 1–16384，默认 4096。'), expectedVersion: string('可选实际内容 SHA256。') }, 'tc.bin.read'),
    tool('bin_verify', '按需读取指定 BIN 并验证真实内容身份，返回 SHA256；这不自动证明协议校验通过，也不发送。', { modelId, resourceId, expectedVersion: string('可选期望内容 SHA256。') }, 'tc.bin.verify'),
    tool('bin_metadata', '查询或修改当前型号 BIN 的内容语义和旧版元数据。修改会使旧发送授权失效，不执行发送。', { modelId, resourceId, operation: { type: 'string', enum: ['get', 'update'], required: true, description: 'get 查询；update 保存元数据。' }, metadata: { type: 'object', additionalProperties: false, properties: { targetType: { type: 'string', enum: ['standard', 'dynamics'] }, payloadSemantics: { type: 'string', enum: ['command_payload', 'full_datagram', 'unknown'] } } } }, args => { if (args.operation !== 'get' && args.operation !== 'update') throw new RuntimeFailure('INVALID_ARGUMENT', 'operation 必须为 get/update。'); return `tc.bin.metadata.${args.operation}`; }),
    tool('bin_decode', '使用明确的当前型号协议反解 BIN，返回匹配候选、参数、枚举、参数注入项或遥测替换规则及校验结果。歧义或无法验证时不自动确认，不修改文件。', { modelId, resourceId, protocolResourceId }, 'tc.bin.decode'),
    tool('symbol_search', '在明确指定的型号 ELF/OUT 中按需解析并检索符号。固件通过综合库登记，不依赖 UI 当前选择。', { modelId, firmwareResourceId: string('当前型号的 ELF/OUT resourceId。', true), query: string('符号名称查询词。', true), ...paging }, 'tc.symbol.search'),
    tool('memory_preview', '仅预览内存修改或下卸的有序物理指令。支持明确固件符号或 addresses 原始地址；不生成文件，不批量发送。', {
      modelId, protocolResourceId, headerParameters: parameters, commandId: string('可选内存协议 command_id；存在多个候选时必须指定。'), operation: { type: 'string', enum: ['write', 'dump'], required: true, description: 'write 内存修改；dump 内存下卸。' },
      firmwareResourceId: string('符号模式必填的 ELF/OUT resourceId。'), qualifiedName: string('精确限定符号名。'), symbolId: integer('可选当前固件符号 ID。'), value: { type: 'json', description: '修改值；大整数建议用十进制或 0x 字符串。' },
      operations: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '可选符号操作数组，每项 qualifiedName/symbolId 和 value/length。' },
      addresses: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '按地址模式：每项 address、dataType/value 或 length。地址建议用 0x 字符串。' }, byteOrder: string('按地址修改的 little 或 big，默认 little。'), ...paging,
    }, args => { if (args.operation !== 'write' && args.operation !== 'dump') throw new RuntimeFailure('INVALID_ARGUMENT', 'operation 必须为 write 或 dump。'); return `tc.memory.${args.operation}.preview`; }),
    tool('event_query', '查询同一公共 Event Store 中当前型号的历史事件。按 after 游标、时间、类型和状态筛选；UDP 已写入不等于设备执行成功。', { modelId, after: integer('单调递增事件游标，默认 0。'), limit: integer('1–500，默认 100。'), type: string('可选精确事件类型。'), status: string('可选精确状态。'), from: string('起始 UTC ISO 时间。'), to: string('结束 UTC ISO 时间。'), category: string('可选 all/send/alert/verdict；当前阶段不会虚构判读事件。') }, 'event.query'),
    tool('runtime_status', '查询当前型号可用的统一 Runtime、真实 TC 能力和版本。服务不可用时返回明确原因，不启动旧 VTC。', { modelId }, 'tc.runtime.status'),
    tool('interface', '查询、校验或设置当前型号接口。仿真配置只允许 loopback；真实发令和真实接口修改默认关闭且需要独立人工确认，Agent 布尔参数不能开启。', { modelId, interfaceId: string('从 list 返回的接口与封装组合 ID。'), operation: { type: 'string', enum: ['list', 'describe', 'check', 'update'], required: true, description: '接口操作。' }, targetType: { type: 'string', enum: ['standard', 'dynamics'] }, expectedRevision: string('可选当前型号通信配置 revision。'), configuration: { type: 'object', additionalProperties: true, description: 'update 的接口设置：host/port/mode/enabled/wrapStandard，可选 standardEnvelope（eb65、zlq_eb90、dms_eb90、sunwise_control），主控专用封装须绑定命名接口与 controlNode，仅 eb65 使用 standardPrefixEncoding 和 standardPrefix。' } }, args => { if (!['list', 'describe', 'check', 'update'].includes(String(args.operation))) throw new RuntimeFailure('INVALID_ARGUMENT', '接口 operation 无效。'); return 'tc.interface.' + args.operation; }),
    tool('send_prepare', '生成或读取实际报文并创建待审核发送请求，不发送。必须指定稳定 requestId，以及 command+protocol、BIN resourceId 或 artifactId 中的一种。', { modelId, requestId: string('本次具体发送的稳定请求 ID，重复 ID 不会重新发送。', true), protocolResourceId: string('命令发送的协议 resourceId。'), commandId: string('命令 ID。'), parameters, resourceId: string('BIN resourceId。'), artifactId: string('当前型号的原生产物 ID。'), expectedVersion: string('BIN 期望实际内容版本。'), expectedPayloadHash: string('先前编码预览的 payloadHash。'), interfaceId: string('接口与封装组合 ID，由接口列表获取。'), interfaceRevision: string('同一接口列表中的配置版本。'), targetType: string('旧请求兼容字段。'), runId: string('可选未来测试运行关联，仅作事件元数据。'), stepId: string('可选未来步骤关联，不引入序列执行。') }, 'tc.send.prepare'),
    tool('command_abort', '取消当前型号尚未发出的发送请求；不能撤回已写入 UDP 的数据报。', { modelId, requestId: string('发送请求 ID。', true) }, 'tc.command.abort'),
    tool('command_prepare_by_name', '用户已给完整指令名称时直接调用：本工具会在指定协议中检索唯一名称，并合并读取字段和 Native 编码预览；只有返回同名候选时才需选择 commandId 后再调用。不创建发送请求、不发送。', { modelId, protocolResourceId, commandName: string('完整指令名称。', true), commandId: string('仅同名候选时从返回值中选择的稳定 ID。'), parameters, targetType: string('仅供旧调用兼容。') }, 'agent.command.prepareByName'),
    tool('memory_generate', '使用明确固件版本及唯一符号生成真实、有序的物理 BIN 产物并登记。返回 physicalIndex、resourceId、sent:false；不会发送任何一条。', { modelId, protocolResourceId, headerParameters: parameters, commandId: string('内存指令 ID；多候选时必填。'), firmwareResourceId: string('已登记固件 resourceId。', true), firmwareVersion: string('symbol_search 返回的固件指纹。', true), operation: { type: 'string', enum: ['write', 'dump'], required: true }, operations: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { symbolId: integer('当前版本符号 ID。'), qualifiedName: string('唯一限定名。'), value: { type: 'json' }, values: { type: 'array', items: { type: 'json' } }, elementCount: integer('批量修改元素数量。'), length: { type: 'json', description: '可选下卸字节长度，由 Native 校验范围；省略使用符号长度。' } } } }, targetType: string('仅供旧调用兼容。') , saveTo }, 'agent.memory.generate'),
    tool('protocol_edit_propose', '对指定整个 JSON 库生成持久化编辑草稿及逐字段 diff，调用 Native 验证完整候选库。绝不写原文件。每项 changes 可为完整 definition、新增、remove 或 commandPatch/fieldEdits。分类通过 categories 和 commandPatch.category 明确修改。', { modelId, protocolResourceId, expectedVersion: string('已读取的协议版本。', true), changes: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } }, categories: { type: 'array', items: { type: 'string' } } }, 'agent.protocol.propose'),
    tool('protocol_edit_apply', '按 VT 设置应用持久化草稿：询问模式保留人工确认，自动推理可直接应用用户已请求的修改；版本冲突停止并保留草稿。不会自动转换 XML，不发送。', { modelId, draftId: string('protocol_edit_propose 返回的草稿 ID。', true), expectedVersion: string('草稿的固定版本。', true) }, 'agent.protocol.apply'),
    tool('send_status', '只读查询当前型号指定 requestId 的 Native 持久状态及审核对象。本机 UDP 写入成功仍表示设备执行结果未知；完整历史字节可通过 event_describe 读取。', { modelId, requestId: string('已创建的 requestId。', true) }, 'tc.command.status'),
    tool('event_describe', '按当前型号读取单个事件记录的完整历史详情和实际发令 HEX；读取发送时保存的快照，不重读可能已变化的 BIN。', { modelId, eventId: string('event_query 返回的 eventId。', true) }, 'event.describe'),
  ];
}
