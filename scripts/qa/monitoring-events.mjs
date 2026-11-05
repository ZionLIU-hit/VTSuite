// Finite, synthetic event-stream driver for isolated monitoring GUI acceptance.
// Place {"id":"unique-id","action":"pulse"|"burst"} in config.root/events-command.json.
// It only reads this fixed command file and calls the registered TM telemetry service.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const name = 'monitoring-events-qa';
export const inject = ['vtsuiteLibrary', 'vtsuiteTelemetry'];

const PROFILE_ID = 'qa-primary';
const MODEL_NAME = '合成型号 A';
const FRAME_INTERVAL_MS = 40;
const PAIRS_BY_ACTION = Object.freeze({ pulse: 8, burst: 80 });
const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function syntheticFrame(abnormal) {
  const bytes = Buffer.alloc(27);
  bytes.writeDoubleBE(abnormal ? 0 : 2, 0);
  bytes.writeDoubleBE(3, 8);
  bytes.writeBigUInt64BE(9007199254740993n, 16);
  bytes[24] = 1;
  bytes.writeUInt16BE(1, 25);
  return bytes.toString('hex');
}

export async function apply(ctx, config) {
  const root = path.resolve(config?.root ?? '');
  if (!config?.root || root === path.parse(root).root || root === path.resolve('.'))
    throw new Error('monitoring events QA requires the isolated seedreport directory in config.root');

  const seedReportPath = path.join(root, 'report.json');
  const commandPath = path.join(root, 'events-command.json');
  const reportPath = path.join(root, 'events-report.json');
  const telemetry = ctx.vtsuiteTelemetry;
  const library = ctx.vtsuiteLibrary;
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  const report = {
    schemaVersion: 1,
    status: 'INITIALIZING',
    syntheticOnly: true,
    profileId: PROFILE_ID,
    model: null,
    commandFile: commandPath,
    active: null,
    commands: [],
  };
  let busy = false;
  let lastCommandId = '';

  const flush = async () => {
    const temporary = `${reportPath}.tmp`;
    await writeFile(temporary, JSON.stringify(report, null, 2), 'utf8');
    await rename(temporary, reportPath);
  };
  const call = (modelId, operation, args = {}) =>
    telemetry.forModel(`tm.${operation}`, { modelId, ...args }, signal);

  try {
    await mkdir(root, { recursive: true });
    try {
      const previous = JSON.parse(await readFile(reportPath, 'utf8'));
      if (typeof previous.lastCommandId === 'string') lastCommandId = previous.lastCommandId;
    } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    const seed = JSON.parse(await readFile(seedReportPath, 'utf8'));
    if (seed.status !== 'READY' || !Array.isArray(seed.models))
      throw new Error('monitoring seed report is not READY');
    const seededModel = seed.models.find(model => model.name === MODEL_NAME);
    if (!seededModel?.id || !seededModel.resourceId)
      throw new Error(`seed report does not contain the fixed model ${MODEL_NAME} and protocol resourceId`);
    const catalog = await library.catalog.load(signal);
    const model = catalog.models.find(item => item.id === seededModel.id && item.name === MODEL_NAME);
    if (!model) throw new Error(`fixed synthetic model ${MODEL_NAME} is not registered in the Catalog`);
    report.model = { id: model.id, name: model.name, resourceId: seededModel.resourceId };
    report.lastCommandId = lastCommandId;
    report.status = 'READY';
    report.readyAt = new Date().toISOString();
    await flush();
  } catch (error) {
    report.status = 'FAIL';
    report.error = error instanceof Error ? error.message : String(error);
    await flush();
    return;
  }

  async function countSessionEvents(sessionId) {
    let offset = 0;
    let count = 0;
    const limit = 200;
    while (true) {
      const result = await call(report.model.id, 'monitor.events', {
        profileId: PROFILE_ID,
        sessionId,
        offset,
        limit,
      });
      const events = result.events ?? [];
      count += events.length;
      if (events.length < limit) return count;
      offset += events.length;
    }
  }

  async function execute(command) {
    const pairs = PAIRS_BY_ACTION[command.action];
    const entry = {
      id: command.id,
      action: command.action,
      status: 'CHECKING',
      requestedPairs: pairs ?? null,
      frameIntervalMs: FRAME_INTERVAL_MS,
      totalFrames: pairs ? pairs * 2 : 0,
      framesApplied: 0,
      completedPairs: 0,
      eventCountBefore: null,
      eventCountAfter: null,
      eventsAdded: null,
      startedAt: new Date().toISOString(),
    };
    report.commands.push(entry);
    report.active = entry.id;
    report.status = 'RUNNING';
    await flush();

    if (!pairs) {
      entry.status = 'REJECTED';
      entry.error = 'action must be pulse or burst';
      entry.finishedAt = new Date().toISOString();
      report.active = null;
      report.status = 'READY';
      await flush();
      return;
    }

    let sessionId = '';
    try {
      const status = await call(report.model.id, 'monitor.status', { profileId: PROFILE_ID });
      const runtime = status.runtime ?? {};
      if (runtime.profileId !== PROFILE_ID || runtime.state !== 'RUNNING' || !runtime.sessionId) {
        entry.status = 'REJECTED';
        entry.error = `fixed profile ${PROFILE_ID} must already be RUNNING; actual=${runtime.state ?? 'UNKNOWN'}`;
        return;
      }
      sessionId = runtime.sessionId;
      entry.sessionId = sessionId;
      entry.eventCountBefore = await countSessionEvents(sessionId);
      entry.status = 'RUNNING';
      await flush();

      let nextFrameAt = Date.now();
      for (let pair = 0; pair < pairs; pair++) {
        for (const abnormal of [true, false]) {
          if (signal.aborted) throw signal.reason ?? new Error('events QA driver stopped');
          const untilFrame = nextFrameAt - Date.now();
          if (untilFrame > 0) await wait(untilFrame);
          const result = await call(report.model.id, 'decode', {
            resourceId: report.model.resourceId,
            hex: syntheticFrame(abnormal),
            apply: true,
          });
          if (result.applied !== true) throw new Error(`synthetic frame was not applied: ${JSON.stringify(result)}`);
          entry.framesApplied++;
          nextFrameAt += FRAME_INTERVAL_MS;
        }
        entry.completedPairs = pair + 1;
        entry.progressPercent = Math.round((entry.completedPairs / pairs) * 100);
        await flush();
      }
      entry.status = 'COMPLETED';
    } catch (error) {
      entry.status = signal.aborted ? 'CANCELLED' : 'ERROR';
      entry.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (sessionId) {
        try {
          entry.eventCountAfter = await countSessionEvents(sessionId);
          entry.eventsAdded = entry.eventCountAfter - (entry.eventCountBefore ?? 0);
        } catch (error) {
          entry.eventCountError = error instanceof Error ? error.message : String(error);
        }
      }
      entry.finishedAt = new Date().toISOString();
      report.active = null;
      report.status = signal.aborted ? 'STOPPED' : 'READY';
      report.lastCompleted = { id: entry.id, action: entry.action, status: entry.status };
      await flush();
    }
  }

  async function pollCommand() {
    let command;
    try {
      command = JSON.parse(await readFile(commandPath, 'utf8'));
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        report.commandReadError = error instanceof Error ? error.message : String(error);
        await flush();
      }
      return;
    }
    if (!command || typeof command.id !== 'string' || !command.id.trim() || command.id === lastCommandId) return;
    lastCommandId = command.id;
    report.lastCommandId = command.id;
    if (command.id.length > 120) {
      report.lastCommand = { id: 'invalid', status: 'REJECTED', error: 'command id must be at most 120 characters' };
      await flush();
      return;
    }
    await execute(command);
  }

  const timer = setInterval(() => {
    if (busy || signal.aborted) return;
    busy = true;
    void pollCommand().catch(async error => {
      report.status = signal.aborted ? 'STOPPED' : 'ERROR';
      report.error = error instanceof Error ? error.message : String(error);
      await flush();
    }).finally(() => { busy = false; });
  }, 200);
  ctx.effect(() => () => {
    clearInterval(timer);
    lifetime.abort(new Error('monitoring events QA driver unloaded'));
  });
}
