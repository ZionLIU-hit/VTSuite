import type {} from '@deepseek-ai/dsh-system-prompt';
import type { Context } from '@deepseek-ai/cordis';
import type { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { defineTool, type ParameterSchemaSpec } from '@deepseek-ai/dsh-tools';
import type {} from '../../vtsuite-runtime-host/src/index.js';
import { runtimeErrorResult } from '../../vtsuite-runtime-host/src/access.js';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { TestingService } from './service.js';
import { testingRemote } from './remote.js';

type Args = Record<string, unknown>;
export const name = 'vtsuite-testing';
export const inject = ['typert', 'vtsuiteRuntime', 'vtsuiteLibrary', 'tools'];

class TestingGateway extends TypertRemoteService {
  static inject = ['typert', 'vtsuiteTesting'];
  constructor(ctx: Context) {
    super(ctx, 'vtsuiteTestingUi', { namespace: 'vtsuiteTesting' });
    (ctx.typert as TypertRegistry).register({
      package: testingRemote.package, face: 'host', schemas: [],
      model: { services: [], events: [], objects: [] }, invocations: testingRemote.descriptors,
    });
  }

  private async handle(action: () => Promise<Args>, signal: AbortSignal) {
    try { return await action(); }
    catch (error) { return runtimeErrorResult(error, signal); }
  }

  @Remote
  request(modelId: string, method: string, args: Args, signal: AbortSignal) {
    return this.handle(() => this.ctx.vtsuiteTesting.forModel(modelId, method, args, signal), signal);
  }

  @Remote
  approvePublication(modelId: string, args: Args, signal: AbortSignal) {
    return this.handle(() => this.ctx.vtsuiteTesting.confirm(modelId, 'test.publish.approve', args, signal), signal);
  }

  @Remote
  startExecution(modelId: string, args: Args, signal: AbortSignal) {
    return this.handle(() => this.ctx.vtsuiteTesting.confirm(modelId, 'test.execute.start', args, signal), signal);
  }

  @Remote
  confirmStep(modelId: string, args: Args, signal: AbortSignal) {
    return this.handle(() => this.ctx.vtsuiteTesting.confirm(modelId, 'test.execute.confirmStep', args, signal), signal);
  }
}

function registerTools(ctx: Context, service: TestingService) {
  const specificationId = { type: 'string', required: true, description: '型号内测试细则 ID。' } as const;
  const runId = { type: 'string', required: true, description: '要读取的运行 ID。' } as const;
  const paging = {
    offset: { type: 'integer', description: '从 0 开始，继续读取时传上次返回的 nextOffset。' },
    limit: { type: 'integer', description: '每页最多 200 条，默认 30 条。' },
  } as const;
  const register = (suffix: string, operation: string, description: string, parameters: ParameterSchemaSpec = {}) => {
    ctx.tools.register(defineTool({
      name: 'vtsuite_test_' + suffix,
      description,
      parameters,
      isConcurrencySafe: () => operation !== 'spec.saveDraft' && operation !== 'draft.upsert',
      output: { schema: { type: 'json' }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
      async execute(args: Args, exec) {
        try {
          return JSON.parse(JSON.stringify(await service.forAgent('test.' + operation, args, exec.agent?.id, exec.signal)));
        } catch (error) { return runtimeErrorResult(error, exec.signal); }
      },
    }));
  };
  register('list', 'spec.list', '列出当前已绑定型号的测试细则草稿。');
  register('draft', 'spec.get', '读取当前型号的一份测试细则草稿。', { specificationId });
  register('preflight', 'spec.preflight', '校验草稿中的步骤、指令与遥测引用，并返回阻断原因供人工审核。', { specificationId });
  register('diff', 'spec.diff', '查看草稿与上一发布版之间的步骤和指令变化。', { specificationId });
  register('save_draft', 'spec.saveDraft', '仅在用户要求保存时写入当前型号的测试细则草稿。遵守 VT 询问或自动推理模式，所有推断写入 inferences，询问模式的推断须经用户确认。', {
    specification: { type: 'object', additionalProperties: true, required: true, description: 'TestSpecification v2 文档，使用领域定义中的 snake_case 字段。' },
    expectedRevision: { type: 'string', description: '覆盖现有草稿时必须使用上一次读取的 revision。' },
    inferences: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '项目包含 field、value、basis，询问模式经用户确认后加 confirmed: true。' },
  });
  register('preview_draft','draft.preview','将自然语言整理为与 upsert_draft 一致的阶段化 draft，返回中文流程复述和结构化草稿，不写入、不发令。先让用户核对初始状态、时序、并行监视和结束条件。',{
    draft:{type:'object',additionalProperties:true,required:true,description:'与 vtsuite_test_upsert_draft 的 draft 完全相同，所有时间参数使用秒。'},
  });
  register('phase_templates', 'phaseTemplate.list', '列出当前型号的判读模板及阶段结构。将 templateId 放入草稿 templateIds 可插入独立副本，不复制发令步骤。');
  register('upsert_draft', 'draft.upsert', '按用户描述的先后顺序编制细则，保存后返回预检。先复述初始化、各阶段进入与退出、顺序步骤、并行监视及结束方式。仅写草稿，不发布、不发令。', {
    draft: {
      type: 'object', additionalProperties: true, required: true,
      description: '时间均为秒。{name, specificationId?, version?, folder?, initialSetup?:{description,steps}, globalMonitors?, phases?:[{phaseId,name,enter?,exit?,steps?,monitors?,subphases?}],steps?,monitors?,templateIds?,endStrategy?}。无需预先分阶段。steps 按序，格式 {name,kind?,command?,anchor?,delaySeconds?,trigger?,triggerTimeoutSeconds?,expect?,timeoutSeconds?,stableSeconds?,plot?}，触发与结果独立计时，0 不限时。阶段内 anchor 可选 PHASE_ENTERED。enter/exit 条件用 {criteria:[{telemetry,op,value}],logic,withinSeconds,holdSeconds,staleSeconds}，退出也可用 {mode:"DURATION",durationSeconds} 或 STEPS_COMPLETED、NEXT_PHASE。monitors 与步骤并行，格式 {name,telemetry,op,value,requirement?,onFail?,plot?,startDelaySeconds?,durationSeconds?,untilPhase?}，默认随阶段结束，跨段填后续 phaseId。重复阶段分别命名唯一 phaseId。endStrategy.mode 取 IMMEDIATE、FIXED_DURATION、UNTIL_CONDITION 或 MANUAL。缺少遥测标识时先查协议，禁止猜测。',
    },
    expectedRevision: { type: 'string', description: '更新已有草稿时可传入上次读取的 revision。' },
    preflight: { type: 'boolean', description: '保存后是否自动执行预检，默认 true。' },
    inferences: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '推断记录，询问模式下需经用户确认。' },
  });
  register('duplicate', 'spec.duplicate', '基于已有细则草稿快速复制一份新工况草稿（自动分配新 ID 并设为草稿状态），可指定新名称与目标分类。', {
    specificationId,
    name: { type: 'string', description: '新工况名称，默认在原名称后加“ - 副本”。' },
    folder: { type: 'string', description: '目标分类路径（可选，默认保留原分类）。' },
  });
  register('published', 'publish.list', '查看当前型号某份细则的不可变发布版本。', { specificationId });
  register('publication', 'publish.get', '读取已发布的细则快照。', {
    specificationId,
    publicationRevision: { type: 'integer', required: true, description: '从发布列表获得的版次。' },
  });
  register('run', 'run.snapshot', '读取当前型号测试任务的运行状态和判读证据。', { runId });
  register('records', 'record.list', '分页列出当前型号的测试运行档案。', paging);
  register('record', 'record.get', '分页读取已归档的运行证据，协助定位异常。', {
    runId, ...paging,
    section: { type: 'string', enum: ['steps', 'abnormalities', 'acknowledgements', 'monitorEvents'],
      description: '选择步骤、异常、异常解除或过程监视事件，默认 steps。' },
  });
}

export function apply(ctx: Context) {
  const service = new TestingService(ctx.vtsuiteRuntime, ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>);
  ctx.provide('vtsuiteTesting', service);
  ctx.effect(() => () => service.dispose());
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const result = await next();
    const sessionId = context.agent?.id;
    if (!sessionId) return result;
    const text = await service.agentContext.read(sessionId, context.signal ?? new AbortController().signal);
    if (text) result.contexts.push({ name: 'vtsuite:testing', text, interpolate: false });
    return result;
  });
  ctx.plugin(TestingGateway);
  registerTools(ctx, service);
}

declare module '@deepseek-ai/cordis' { interface Context { vtsuiteTesting: TestingService } }
