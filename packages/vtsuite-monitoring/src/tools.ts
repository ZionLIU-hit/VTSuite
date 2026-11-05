import { defineTool, type ParameterSchemaSpec, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { TelemetryService } from '../../vtsuite-telemetry/src/service.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import { runtimeErrorResult } from '../../vtsuite-runtime-host/src/access.js';

export type MonitorApprove = (input: {
  agent: NonNullable<ToolRunContext['agent']>;
  toolName: string;
  callId: ToolRunContext['callId'];
  reason: string;
  signal: AbortSignal;
}) => Promise<boolean>;

const modelId = { type: 'string' as const, description: '由当前真实 DSH 会话关联的型号；可省略，不能切换到该会话无权访问的型号。' };
const profileId = { type: 'string' as const, required: true, description: '当前型号的准则 ID。' };
const object = { type: 'object' as const, additionalProperties: true };
const lifecycle = new Set(['start', 'pause', 'resume', 'stop', 'stopAll', 'acknowledge', 'clearEvents']);

type Scope = Awaited<ReturnType<TelemetryService['access']['forAgent']>>;
interface CapturedState {
  modelId: string;
  rootPath?: string;
  binding: { resourceId?: string; version?: string };
  profiles: Map<string, string>;
  sessions: { profileId: string; sessionId: string; state: string }[];
  event?: { profileId: string; eventId: string; sessionId?: string; needsAcknowledgement: boolean; acknowledged: boolean };
}

const profileSignature = (profile: Record<string, any>) => {
  const { runtime: _runtime, validation: _validation, ...definition } = profile;
  // Preserve the last session identity/state even after STOPPED. Comparing only
  // active workspace sessions misses a start-stop ABA while approval is pending.
  const runtime = profile.runtime ?? {};
  return JSON.stringify({
    definition,
    runtimeIdentity: [String(runtime.sessionId ?? ''), String(runtime.state ?? 'STOPPED')],
  });
};
const sessionSignature = (sessions: CapturedState['sessions']) => JSON.stringify(
  sessions.map(session => [session.profileId, session.sessionId, session.state]).sort((a, b) => `${a[0]}:${a[1]}`.localeCompare(`${b[0]}:${b[1]}`)),
);

async function captureState(
  service: TelemetryService,
  agentId: string,
  requestedModelId: string | undefined,
  operation: string,
  args: Record<string, any>,
  signal: AbortSignal,
): Promise<CapturedState> {
  const scope = await service.access.forAgent(agentId, requestedModelId, signal) as Scope;
  const modelId = String(scope.modelId);
  const call = (name: string, values: Record<string, any> = {}) => service.forAgent('tm.monitor.' + name, { ...values, modelId }, agentId, signal);
  const [listing, workspace] = await Promise.all([call('list'), call('workspace')]);
  const profiles = new Map<string, string>();
  for (const profile of listing.profiles ?? []) profiles.set(profile.profile_id, profileSignature(profile));
  const sessions = (workspace.sessions ?? []).map((session: Record<string, any>) => ({
    profileId: String(session.profileId ?? ''), sessionId: String(session.sessionId ?? ''), state: String(session.state ?? ''),
  }));
  let event: CapturedState['event'];
  if (operation === 'acknowledge') {
    const events = await call('events', { filterProfileId: args.profileId, category: 'all', limit: 1000 });
    const match = (events.events ?? []).find((value: Record<string, any>) => value.event_id === args.eventId && value.profile_id === args.profileId);
    if (!match || match.needs_acknowledgement !== true || match.acknowledged === true)
      throw new RuntimeFailure('ACKNOWLEDGEMENT_NOT_AVAILABLE', '该事件不是仍待确认的告警发生事件，未执行确认。');
    event = { profileId: match.profile_id, eventId: match.event_id, sessionId: match.session_id, needsAcknowledgement: true, acknowledged: false };
  }
  const profile = String(args.profileId ?? '');
  if (['start', 'pause', 'resume', 'stop'].includes(operation) && !profiles.has(profile))
    throw new RuntimeFailure('PROFILE_NOT_FOUND', '当前型号中没有该监视准则。');
  if (operation === 'stopAll' && !sessions.length)
    throw new RuntimeFailure('NO_ACTIVE_MONITORS', '当前型号没有正在运行或暂停的监视。');
  const target = sessions.find((session: Record<string, any>) => session.profileId === profile);
  if (operation === 'start' && target) throw new RuntimeFailure('SESSION_STATE_CONFLICT', '该准则已有活动会话，不能再次启动。');
  if (operation === 'pause' && target?.state !== 'RUNNING') throw new RuntimeFailure('SESSION_STATE_CONFLICT', '该准则不处于运行状态，不能暂停。');
  if (operation === 'resume' && target?.state !== 'PAUSED') throw new RuntimeFailure('SESSION_STATE_CONFLICT', '该准则不处于暂停状态，不能恢复。');
  if (operation === 'stop' && !target) throw new RuntimeFailure('SESSION_STATE_CONFLICT', '该准则没有活动会话可停止。');
  if (args.sessionId && target?.sessionId !== args.sessionId) throw new RuntimeFailure('SESSION_CHANGED', '准则会话已变化；请重新读取状态后操作。');
  return {
    modelId, rootPath: scope.rootPath,
    binding: { resourceId: listing.binding?.resource_id, version: listing.binding?.version },
    profiles, sessions, event,
  };
}

function stateMatches(before: CapturedState, after: CapturedState, operation: string, args: Record<string, any>) {
  if (before.modelId !== after.modelId || before.rootPath !== after.rootPath
    || before.binding.resourceId !== after.binding.resourceId || before.binding.version !== after.binding.version) return false;
  const profileId = String(args.profileId ?? '');
  if (profileId && before.profiles.get(profileId) !== after.profiles.get(profileId)) return false;
  if (operation === 'stopAll') return sessionSignature(before.sessions) === sessionSignature(after.sessions);
  if (operation === 'start' || operation === 'pause' || operation === 'resume' || operation === 'stop') {
    const original = before.sessions.find(session => session.profileId === profileId);
    const current = after.sessions.find(session => session.profileId === profileId);
    if (original?.sessionId !== current?.sessionId || original?.state !== current?.state) return false;
  }
  if (before.event) {
    return before.event.needsAcknowledgement === true && before.event.acknowledged === false
      && after.event?.profileId === before.event.profileId && after.event.eventId === before.event.eventId
      && after.event.sessionId === before.event.sessionId && after.event.needsAcknowledgement === true && after.event.acknowledged === false;
  }
  return true;
}

export function createMonitoringTools(service: TelemetryService, approve: MonitorApprove): ToolDefinition[] {
  const define = (
    name: string,
    description: string,
    parameters: Record<string, unknown>,
    operation: string,
  ): ToolDefinition => defineTool({
    name: 'vtsuite_monitor_' + name,
    description,
    parameters: parameters as ParameterSchemaSpec,
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(rawArgs, execution) {
      try {
        execution.signal.throwIfAborted();
        const args = rawArgs as Record<string, any>;
        const agentId = execution.agent?.id;
        if (lifecycle.has(operation)) {
          if (!execution.agent) throw new RuntimeFailure('MODEL_CONTEXT_REQUIRED', '监视状态操作必须来自当前真实 DSH 型号会话。');
          const before = await captureState(service, agentId!, args.modelId, operation, args, execution.signal);
          const eventIdentity = before.event ? `${before.event.profileId}/${before.event.eventId}` : '';
          const targetSession = before.sessions.find(session => session.profileId === args.profileId);
          const sessionIdentity = operation === 'stopAll'
            ? before.sessions.map(session => `${session.profileId}/${session.sessionId}`).join(', ')
            : targetSession?.sessionId ?? '尚未启动';
          const allowed = await approve({
            agent: execution.agent,
            toolName: execution.name,
            callId: execution.callId,
            reason: `批准状态监视操作 ${operation}；型号 ${before.modelId}；协议资源 ${before.binding.resourceId ?? '无'}@${before.binding.version ?? '无'}；准则 ${args.profileId ?? '整型号全部活动准则'}；会话 ${sessionIdentity}；事件 ${eventIdentity}。批准后将复核型号、协议、准则和会话身份。`,
            signal: execution.signal,
          });
          execution.signal.throwIfAborted();
          if (!allowed) throw new RuntimeFailure('APPROVAL_REQUIRED', '用户未批准此状态监视操作。');
          const after = await captureState(service, agentId!, before.modelId, operation, args, execution.signal);
          if (!stateMatches(before, after, operation, args))
            throw new RuntimeFailure('MONITOR_REQUEST_STALE', '等待批准期间型号协议、准则、会话或告警状态已变化；未执行该操作，请重新读取后发起。');
          const result = await service.forAgent('tm.monitor.' + operation, { ...args, modelId: before.modelId }, agentId, execution.signal);
          execution.signal.throwIfAborted();
          return result;
        }
        return await service.forAgent('tm.monitor.' + operation, args, agentId, execution.signal);
      } catch (error) { return runtimeErrorResult(error, execution.signal); }
    },
  });
  const paging = { offset: { type: 'integer' as const, description: '结果页偏移。' }, limit: { type: 'integer' as const, description: '结果页大小。' } };
  return [
    define('profiles', '列出当前会话型号的监视准则及协议校验状态。', { modelId, ...paging }, 'list'),
    define('workspace', '查询此型号全部准则的运行状态、活动会话、告警和无法判定计数。', { modelId }, 'workspace'),
    define('profile', '读取一个准则的完整配置、协议校验及运行快照。', { modelId, profileId }, 'get'),
    define('validate', '校验一个准则草稿；只读，不保存或启动。', { modelId, profile: { ...object, required: true } }, 'validate'),
    define('events', '分页查询此型号跨准则监视事件；profileId省略表示全部准则。', { modelId, profileId: { type: 'string', description: '可选准则 ID。' }, category: { type: 'string', description: 'all/important/alarms/active/pending/run。' }, sessionId: { type: 'string', description: '可选运行 Session。' }, ...paging }, 'events'),
    define('sessions', '查询当前型号准则运行历史。', { modelId, profileId: { type: 'string', description: '可选准则 ID。' }, ...paging }, 'sessions'),
    define('start', '开始指定准则；执行前逐次征得用户批准，并在批准后复核协议和会话身份。', { modelId, profileId }, 'start'),
    define('pause', '暂停指定准则；执行前逐次征得用户批准，并在批准后复核会话身份。', { modelId, profileId, sessionId: { type: 'string', description: '可选预期 Session ID；会话变化时操作会被拒绝。' } }, 'pause'),
    define('resume', '继续指定准则；执行前逐次征得用户批准，并在批准后复核会话身份。', { modelId, profileId, sessionId: { type: 'string', description: '可选预期 Session ID；会话变化时操作会被拒绝。' } }, 'resume'),
    define('stop', '停止指定准则；执行前逐次征得用户批准，并在批准后复核会话身份。', { modelId, profileId, sessionId: { type: 'string', description: '可选预期 Session ID；会话变化时操作会被拒绝。' } }, 'stop'),
    define('stop_all', '停止当前型号全部活动监视；用户批准后再次核对活动 Session 列表。', { modelId }, 'stopAll'),
    define('acknowledge', '确认原生判定为需要确认的告警发生事件；恢复事件或已确认事件会被拒绝。', { modelId, profileId, eventId: { type: 'string', required: true, description: '告警发生事件 ID。' } }, 'acknowledge'),
    define('clear_display', '清空当前型号全部监视事件的显示边界；归档仍保留，执行前逐次征得用户批准。', { modelId }, 'clearEvents'),
  ];
}
