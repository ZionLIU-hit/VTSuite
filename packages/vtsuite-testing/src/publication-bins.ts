import path from 'node:path';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';

type Command = {
  command_id: string; command_name: string; command_payload_hex: string; semantics: string;
  interface_snapshot: Record<string, unknown>; target_type: string; datagram_count: number;
  dependency: { bin_resource_id?: string; artifact_id?: string; bin_metadata?: Record<string, unknown> };
};
type FrozenStep = { step_id: string; compiled_commands: Command[];
  compiled_branches?: { branch_id: string; compiled_commands: Command[] }[] };
export type FrozenPublication = { specification_id: string; publication_revision: number;
  specification: { name: string }; frozen_steps: FrozenStep[] };

function filePart(name: string) {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 60);
}

// The caller reads the verified publication from Runtime, never the current
// draft or the live BIN. Each entry describes one payload, even for split sends.
export async function exportPublicationBins(snapshot: FrozenPublication, directory: string, signal: AbortSignal) {
  if (!path.isAbsolute(directory)) throw new RuntimeFailure('INVALID_ARGUMENT', '请选择导出文件夹。');
  const rows = snapshot.frozen_steps.flatMap(step => [
    ...step.compiled_commands.map(command => ({ command, stepId: step.step_id, branchId: undefined })),
    ...(step.compiled_branches ?? []).flatMap(branch => branch.compiled_commands.map(command => ({
      command, stepId: step.step_id, branchId: branch.branch_id,
    }))),
  ]);
  if (!rows.length) throw new RuntimeFailure('NO_COMMANDS', '该发布版本没有可导出的指令。');
  const revision = snapshot.publication_revision;
  const folder = path.join(directory, (filePart(snapshot.specification.name) || '测试细则') + '_R' + revision + '_BIN');
  try { await mkdir(folder); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new RuntimeFailure('FILE_EXISTS', '导出目录已存在，请另选位置。已有文件保持不变。' + folder);
    throw error;
  }
  try {
    const commands: Record<string, unknown>[] = [];
    for (const { command, stepId, branchId } of rows) {
      signal.throwIfAborted();
      const hex = command.command_payload_hex;
      if (!hex || hex.length % 2 || /[^0-9a-f]/i.test(hex))
        throw new RuntimeFailure('PUBLICATION_INTEGRITY_FAILED', '固化指令没有完整的 BIN 字节。');
      const bytes = Buffer.from(hex, 'hex');
      const file = 'R' + revision + '_' + String(commands.length + 1).padStart(3, '0') + '_' +
        filePart((command.command_name || command.command_id || '指令').replace(/\.bin$/i, '')) + '.bin';
      await writeFile(path.join(folder, file), bytes, { flag: 'wx', signal });
      commands.push({ file, size: bytes.length, step_id: stepId, branch_id: branchId,
        command_id: command.command_id, command_name: command.command_name,
        bin_resource_id: command.dependency?.bin_resource_id, artifact_id: command.dependency?.artifact_id,
        semantics: command.semantics, target_type: command.target_type, datagram_count: command.datagram_count,
        interface_snapshot: command.interface_snapshot, bin_metadata: command.dependency?.bin_metadata });
    }
    const manifest = { specification_id: snapshot.specification_id, name: snapshot.specification.name,
      publication_revision: revision, commands };
    await writeFile(path.join(folder, '指令清单.json'), JSON.stringify(manifest, null, 2), { flag: 'wx', signal });
    return { status: 'OK', directory: folder, count: commands.length };
  } catch (error) {
    // mkdir above succeeded exclusively for this export.
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}
