import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { RuntimeManager } from '../packages/vtsuite-runtime-host/src/manager.js';
import { resourceId } from '../packages/vtsuite-library/src/search/resources.js';
export async function tcFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vtsuite-tc-'));
  const resources = path.join(root, '型号 中文 空格'); await mkdir(resources);
  const protocolPath = path.join(resources, 'protocol.json');
  await writeFile(protocolPath, JSON.stringify({ commands: [{ command_id: 'TC-DEMO', name: '测试指令', category: '验证', format: { packet_id: '16 01', packet_control: 'C0 00', packet_type: '20' }, target_type: 'standard', parameters: [
    { name: 'Mode', input_type: 'uint8', output_type: 'uint8', input_value: 0, input_options: [{ label: '关闭', value: 0 }, { label: '开启', value: 1 }] },
    { name: 'Value', input_type: 'uint16', output_type: 'uint16', byte_order: 'little', input_value: 0, min: 0, max: 1000 },
  ] }] }));
  const manager = new RuntimeManager({ executable: path.resolve(process.env.VTSUITE_TEST_RUNTIME ?? 'packages/vtsuite-all/runtime/vtsuite-runtime.exe'), stateDirectory: path.join(root, 'runtime'), timeoutMs: 10000 });
  await manager.acquire('test-consumer-without-ui', ['tc']);
  const scope = { modelId: 'model-a', rootPath: resources, actor: { kind: 'test' }, sources: [
    { id: 'source-dir', modelId: 'model-a', absolutePath: resources, type: 'directory', displayName: '协议与BIN', category: 'protocol', resourceKind: 'command_library' },
    { id: 'source-protocol', modelId: 'model-a', absolutePath: protocolPath, type: 'file', displayName: '协议', category: 'protocol', resourceKind: 'tc_protocol' },
  ] as { id: string; modelId: string; absolutePath: string; type: string; displayName: string; category: string; resourceKind?: string }[] };
  const protocolResourceId = resourceId('source-protocol', '');
  const call = (method: string, args: Record<string, unknown> = {}) => manager.call(method, { ...args, modelId: scope.modelId, scope });
  const operator = (args: Record<string, unknown>) => manager.confirmOperatorAction('tc.send.confirm', { ...args, modelId: scope.modelId, scope });
  return { root, resources, manager, scope, protocolPath, protocolResourceId, call, operator,
    async dispose() { await manager.stop(); await rm(root, { recursive: true, force: true }); } };
}
