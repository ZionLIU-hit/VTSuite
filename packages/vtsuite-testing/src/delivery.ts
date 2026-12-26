import type { Step, Expectation } from '../../vtsuite-core/src/testing/step.js';
import { describeExpectation, summarizeDispatch } from '../../vtsuite-core/src/testing/review-text.js';
import { formatDuration } from '../../vtsuite-core/src/testing/duration.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';

type Command = {
  command_id: string; command_name: string; command_payload_hex: string; wire_hex: string; semantics: string;
  physical_step_id: string; payload_sha256: string;
  interface_snapshot: Record<string, unknown>; target_type: string; datagram_count: number;
  dependency: { bin_resource_id?: string; artifact_id?: string; bin_metadata?: Record<string, unknown> };
};
type FrozenStep = { step_id: string; compiled_commands: Command[];
  compiled_branches?: { branch_id: string; compiled_commands: Command[] }[] };
export type FrozenPublication = { specification_id: string; publication_revision: number;
  specification: { name: string; steps: Step[] };
  snapshot_sha256: string; frozen_steps: FrozenStep[] };

function expectationLines(group?: Expectation) {
  const lines = describeExpectation(group);
  if (group?.stable_for_ms) lines.push('连续满足 ' + group.stable_for_ms + ' ms');
  if (lines.length) lines.push(group?.timeout_ms ? '时限 ' + group.timeout_ms + ' ms' : '不限时');
  return lines;
}

export function deliveryStepPresentation(step: Step) {
  const dispatch = step.dispatch;
  const conditions = describeExpectation(dispatch?.criteria_group);
  // Trigger groups can still carry legacy verdict timing that the runner ignores.
  if (dispatch?.mode === 'CONDITION' || conditions.length)
    conditions.push('等待上限 ' + (dispatch?.timeout_ms ? formatDuration(dispatch.timeout_ms) : '不限时'));
  return {
    dispatch: summarizeDispatch(dispatch),
    conditions,
    expectations: expectationLines(step.expectation),
    branches: step.payload?.conditional_branches?.map(branch => ({
      name: branch.name || branch.branch_id,
      conditions: describeExpectation(branch.criteria_group ?? branch.dispatch?.criteria_group),
      expectations: expectationLines(branch.expectation),
    })),
  };
}

function filePart(name: string) {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 60);
}

// The verified snapshot is resolved by Runtime immediately before export.
// All delivered paths are relative to the package, including repeated BIN uses.
export async function exportDelivery(snapshot: FrozenPublication, directory: string, signal: AbortSignal, runtime: string) {
  if (!path.isAbsolute(directory)) throw new RuntimeFailure('INVALID_ARGUMENT', '请选择导出文件夹。');
  const revision = snapshot.publication_revision;
  const name = snapshot.specification.name;
  const now = new Date();
  const stamp = [now.getFullYear(), now.getMonth() + 1, now.getDate(), '-', now.getHours(), now.getMinutes(), now.getSeconds()]
    .map(value => typeof value === 'string' ? value : String(value).padStart(2, '0')).join('');
  const folder = path.join(directory, (filePart(name) || '测试细则') + '_R' + revision + '_' + stamp);
  try { await mkdir(folder); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new RuntimeFailure('FILE_EXISTS', '交付包目录已存在，未覆盖。' + folder);
    throw error;
  }
  const writeJson = (file: string, data: unknown) =>
    writeFile(path.join(folder, file), JSON.stringify(data, null, 2), { flag: 'wx', signal });
  try {
    await mkdir(path.join(folder, 'resources'));
    await mkdir(path.join(folder, 'commands'));
    const names = new Map(snapshot.specification.steps.map(step => [step.step_id, step.step_name]));
    const commands: Record<string, unknown>[] = [];
    const byStep = new Map<string, Record<string, unknown>[]>();
    const linked = new Map<string, string>();
    const versions = new Map<string, string>();
    let count = 0;
    for (const step of snapshot.frozen_steps) {
      const entries: Record<string, unknown>[] = [];
      byStep.set(step.step_id, entries);
      const stepName = names.get(step.step_id) || step.step_id;
      for (const group of [step, ...step.compiled_branches ?? []]) {
        const branch = 'branch_id' in group ? group.branch_id : undefined;
        for (const [index, command] of group.compiled_commands.entries()) {
          signal.throwIfAborted();
          const hex = command.command_payload_hex;
          if (!hex || hex.length % 2 || /[^0-9a-f]/i.test(hex))
            throw new RuntimeFailure('PUBLICATION_INTEGRITY_FAILED', '细则指令没有完整的 BIN 字节。');
          const resource = command.dependency?.bin_resource_id;
          let file = resource && linked.get(resource);
          if (file && resource && versions.get(resource) !== command.payload_sha256)
            throw new RuntimeFailure('RESOURCE_CHANGED', '同一 BIN 在导出期间发生变化，请重新导出。');
          if (!file) {
            const tag = [stepName, branch, group.compiled_commands.length > 1 ? '指令' + (index + 1) : ''].filter(Boolean).join('__');
            file = 'commands/' + String(++count).padStart(3, '0') + '_' + filePart(tag.replace(/\.bin$/i, '')) + '.bin';
            await writeFile(path.join(folder, file), Buffer.from(hex, 'hex'), { flag: 'wx', signal });
            if (resource) { linked.set(resource, file); versions.set(resource, command.payload_sha256); }
          }
          const entry = { order: commands.length + 1, file, size: hex.length / 2, logical_step_id: step.step_id,
            step_name: stepName, branch_id: branch, physical_index: index, physical_step_id: command.physical_step_id,
            command_id: command.command_id, command_name: command.command_name, resource_id: resource ?? command.dependency?.artifact_id,
            binary_payload_semantics: command.semantics, target_type: command.target_type, datagram_count: command.datagram_count,
            sha256: command.payload_sha256, interface_snapshot: command.interface_snapshot, bin_metadata: command.dependency?.bin_metadata };
          entries.push(entry);
          commands.push(entry);
        }
      }
    }
    const plan = { ...snapshot.specification, publication: { publication_revision: revision },
      steps: snapshot.specification.steps.map(step => ({ ...step, business_presentation: {
        ...deliveryStepPresentation(step), published_bins: byStep.get(step.step_id) ?? [],
      } })) };
    const manifest = { specification_id: snapshot.specification_id, specification_name: name,
      publication_revision: revision, exported_at: new Date().toISOString(), commands,
      release_snapshot_file: 'resources/release-snapshot.json', testplan_file: 'testplan.json', docx_file: '测试细则.docx' };
    await writeJson(manifest.release_snapshot_file, snapshot);
    // Keep model-specific IDs in the snapshot and manifest. The delivery plan
    // must be navigable without access to that model's resource registry.
    const portable = JSON.stringify(plan, (key, value) =>
      ['bin_resource_id', 'binResourceId', 'resourceId', 'resource_id'].includes(key) && linked.has(value) ? linked.get(value) : value, 2);
    await writeFile(path.join(folder, manifest.testplan_file), portable, { flag: 'wx', signal });
    await writeJson('manifest.json', manifest);
    try {
      await promisify(execFile)(path.join(runtime, 'python', 'python.exe'), ['-I', '-B', '-X', 'utf8',
        path.join(runtime, 'tools', 'testing', 'document_renderer.py'), 'delivery',
        path.join(folder, manifest.testplan_file), path.join(folder, manifest.docx_file)],
        { cwd: runtime, signal, timeout: 120_000, windowsHide: true });
    } catch (error) {
      signal.throwIfAborted();
      throw new RuntimeFailure('TEST_EXPORT_FAILED', '生成测试细则 Word 失败。' + (error as Error).message.slice(-240));
    }
    return { status: 'OK', directory: folder, count };
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}
