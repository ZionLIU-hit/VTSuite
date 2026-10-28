import { defineTool, type ParameterSchemaSpec, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { TelecommandService } from './service.js';
import { runtimeErrorResult } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
const string = (description: string, required = false) => ({ type: 'string' as const, description, ...(required ? { required: true as const } : {}) });
const integer = (description: string) => ({ type: 'integer' as const, description });
const modelId = string('可省略；由真实 Session/Workspace 关联确定。不能指定其他型号。');
const protocolResourceId = string('综合库或 tc_protocol_list 返回的协议 resourceId，不能用绝对路径代替。', true);
const commandId = string('该协议中的稳定 command_id。', true);
const resourceId = string('当前型号登记 BIN 的 resourceId。', true);
const parameters = { type: 'object' as const, additionalProperties: true, description: '以协议字段名称为键的业务参数；编码、范围、枚举和校验由 Native Core 处理。' };
const command = { modelId, protocolResourceId, commandId, parameters };
const paging = { offset: integer('分页偏移，默认 0。'), limit: integer('每页返回数量，通常 1–100。') };
export function createTelecommandTools(service: TelecommandService): ToolDefinition[] {
  const tool = (name: string, description: string, schema: ParameterSchemaSpec, method: string | ((args: Record<string, unknown>) => string)) => defineTool({
    name: 'vtsuite_tc_' + name, description, parameters: schema,
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      try {
        exec.signal.throwIfAborted();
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
    tool('command_preview', '只校验和预览真实 Native 编码，不保存或发送。返回实际 HEX、字节数、payloadHash、校验和字段范围；长报文按范围返回。', { ...command, targetType: string('可选 standard 或 dynamics。'), byteOffset: integer('HEX 字节偏移，默认 0。'), byteLength: integer('HEX 范围长度 1–16384，默认 4096。') }, 'tc.command.preview'),
    tool('command_generate', '校验并生成独立 BIN 产物，登记到现有综合库并加入 BIN 工作集。绝不发送。', { ...command, targetType: string('可选 standard 或 dynamics。') }, 'tc.command.generate'),
    tool('bin_list', '列出当前型号已登记 BIN 的轻量元数据，同时标记是否已打开。不会读取全部 payload 或逐文件计算 SHA。', { modelId, sourceId: string('可选当前型号来源 ID。'), query: string('可选文件名过滤。'), ...paging }, 'tc.bin.list'),
    tool('bin_describe', '描述指定 BIN 的当前文件信息、发送目标和内容语义；未 verify 的列表状态不能当作完整性通过。', { modelId, resourceId }, 'tc.bin.describe'),
    tool('bin_read', '按范围读取当前磁盘 BIN 字节并返回 HEX，不使用 UI 缓存。可提供先前 verify 的 expectedVersion 拒绝外部变化。', { modelId, resourceId, offset: integer('字节偏移，默认 0。'), length: integer('读取字节数 1–16384，默认 4096。'), expectedVersion: string('可选实际内容 SHA256。') }, 'tc.bin.read'),
    tool('bin_verify', '按需读取指定 BIN 并验证真实内容身份，返回 SHA256；这不自动证明协议校验通过，也不发送。', { modelId, resourceId, expectedVersion: string('可选期望内容 SHA256。') }, 'tc.bin.verify'),
    tool('bin_metadata', '查询或修改当前型号 BIN 的正式发送目标与内容语义。修改会使旧发送授权失效，不执行发送。', { modelId, resourceId, operation: { type: 'string', enum: ['get', 'update'], required: true, description: 'get 查询；update 保存元数据。' }, metadata: { type: 'object', additionalProperties: false, properties: { targetType: { type: 'string', enum: ['standard', 'dynamics'] }, payloadSemantics: { type: 'string', enum: ['command_payload', 'full_datagram', 'unknown'] } } } }, args => { if (args.operation !== 'get' && args.operation !== 'update') throw new RuntimeFailure('INVALID_ARGUMENT', 'operation 必须为 get/update。'); return `tc.bin.metadata.${args.operation}`; }),
    tool('bin_decode', '使用明确的当前型号协议反解 BIN，返回真实匹配、参数、枚举及校验/长度错误；不修改文件。', { modelId, resourceId, protocolResourceId }, 'tc.bin.decode'),
    tool('symbol_search', '在明确指定的型号 ELF/OUT 中按需解析并检索符号。固件通过综合库登记，不依赖 UI 当前选择。', { modelId, firmwareResourceId: string('当前型号的 ELF/OUT resourceId。', true), query: string('符号名称查询词。', true), ...paging }, 'tc.symbol.search'),
    tool('memory_preview', '仅预览内存修改或下卸的有序物理指令。支持明确固件符号或 addresses 原始地址；不生成文件，不批量发送。', {
      modelId, protocolResourceId, commandId: string('可选内存协议 command_id；存在多个候选时必须指定。'), operation: { type: 'string', enum: ['write', 'dump'], required: true, description: 'write 内存修改；dump 内存下卸。' },
      firmwareResourceId: string('符号模式必填的 ELF/OUT resourceId。'), qualifiedName: string('精确限定符号名。'), symbolId: integer('可选当前固件符号 ID。'), value: { type: 'json', description: '修改值；大整数建议用十进制或 0x 字符串。' },
      operations: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '可选符号操作数组，每项 qualifiedName/symbolId 和 value/length。' },
      addresses: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '按地址模式：每项 address、dataType/value 或 length。地址建议用 0x 字符串。' }, byteOrder: string('按地址修改的 little 或 big，默认 little。'), ...paging,
    }, args => { if (args.operation !== 'write' && args.operation !== 'dump') throw new RuntimeFailure('INVALID_ARGUMENT', 'operation 必须为 write 或 dump。'); return `tc.memory.${args.operation}.preview`; }),
    tool('event_query', '查询同一公共 Event Store 中当前型号的历史事件。按 after 游标、时间、类型和状态筛选；UDP 已写入不等于设备执行成功。', { modelId, after: integer('单调递增事件游标，默认 0。'), limit: integer('1–500，默认 100。'), type: string('可选精确事件类型。'), status: string('可选精确状态。'), from: string('起始 UTC ISO 时间。'), to: string('结束 UTC ISO 时间。'), category: string('可选 all/send/alert/verdict；当前阶段不会虚构判读事件。') }, 'event.query'),
    tool('runtime_status', '查询当前型号可用的统一 Runtime、真实 TC 能力和版本。服务不可用时返回明确原因，不启动旧 VTC。', { modelId }, 'tc.runtime.status'),
    tool('interface', '查询、校验或设置当前型号接口。仿真配置只允许 loopback；真实发令和真实接口修改默认关闭且需要独立人工确认，Agent 布尔参数不能开启。', { modelId, operation: { type: 'string', enum: ['list', 'describe', 'check', 'update'], required: true, description: '接口操作。' }, targetType: { type: 'string', enum: ['standard', 'dynamics'] }, configuration: { type: 'object', additionalProperties: true, description: 'update 的接口设置：host/port/mode/enabled/wrapStandard/maxDatagramBytes。' } }, args => { if (!['list', 'describe', 'check', 'update'].includes(String(args.operation))) throw new RuntimeFailure('INVALID_ARGUMENT', '接口 operation 无效。'); return 'tc.interface.' + args.operation; }),
    tool('send_prepare', '生成或读取实际报文并创建待审核发送请求，不发送。必须指定稳定 requestId，以及 command+protocol、BIN resourceId 或 artifactId 中的一种。', { modelId, requestId: string('本次具体发送的稳定请求 ID，重复 ID 不会重新发送。', true), protocolResourceId: string('命令发送的协议 resourceId。'), commandId: string('命令 ID。'), parameters, resourceId: string('BIN resourceId。'), artifactId: string('当前型号的原生产物 ID。'), expectedVersion: string('BIN 期望实际内容版本。'), expectedPayloadHash: string('先前编码预览的 payloadHash。'), targetType: string('命令的可选发送目标；BIN 应通过正式 metadata API 设置。'), runId: string('可选未来测试运行关联，仅作事件元数据。'), stepId: string('可选未来步骤关联，不引入序列执行。') }, 'tc.send.prepare'),
    tool('send_confirm', '受控确认入口。普通 Agent 不持有 Runtime 人工授权密钥，不能用 approved=true 绕过；需要用户在遥控工作台审核明确请求后才可物理发送。', { modelId, requestId: string('待审核请求 ID。', true), decision: { type: 'string', enum: ['approve', 'deny'], required: true, description: '确认意图；不等于授权证明。' }, bindingMessage: string('Native 请求返回的不可变绑定。', true) }, 'tc.send.confirm'),
    tool('command_abort', '取消当前型号尚未发出的发送请求；不能撤回已写入 UDP 的数据报。', { modelId, requestId: string('发送请求 ID。', true) }, 'tc.command.abort'),
  ];
}
