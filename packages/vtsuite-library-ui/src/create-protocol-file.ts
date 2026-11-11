import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { createServices } from '../../vtsuite-library/src/index.js';
import { resourceId } from '../../vtsuite-library/src/search/resources.js';
import { LibraryScopeResolver } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import type { TelecommandService } from '../../vtsuite-telecommand/src/service.js';
import type { TelemetryService } from '../../vtsuite-telemetry/src/service.js';
import { newTelemetryProtocol } from '../../vtsuite-telemetry/src/protocol-defaults.js';

const protocolKinds = ['tc_protocol', 'tm_protocol', 'tm_protocol_set'] as const;
type ProtocolKind = typeof protocolKinds[number];
type PickProtocolPath = (directory: string, kind: ProtocolKind, signal: AbortSignal) => Promise<{ path: string; kind: ProtocolKind } | null>;

const pickProtocolPath: PickProtocolPath = async (directory, kind, signal) => {
  if (process.platform !== 'win32') throw new RuntimeFailure('UNSUPPORTED_PLATFORM', '新建协议文件需要 Windows 保存对话框。');
  const script = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
Add-Type -AssemblyName System.Windows.Forms
$picker = New-Object System.Windows.Forms.SaveFileDialog
$picker.Title = '新建协议文件'
$picker.Filter = '遥控协议库 (*.json)|*.json|遥测协议 (*.json)|*.json|遥测协议集 (*.json)|*.json'
$picker.FilterIndex = [int]$env:VTSUITE_PROTOCOL_FILTER
$picker.InitialDirectory = $env:VTSUITE_PROTOCOL_DIRECTORY
$picker.DefaultExt = 'json'
$picker.AddExtension = $true
$picker.OverwritePrompt = $false
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.Opacity = 0
$owner.Show()
try {
  if ($picker.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Write((@{ path = $picker.FileName; filter = $picker.FilterIndex } | ConvertTo-Json -Compress))
  }
} finally {
  $picker.Dispose()
  $owner.Dispose()
}`;
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
    windowsHide: true, signal, encoding: 'utf8',
    env: { ...process.env, VTSUITE_PROTOCOL_DIRECTORY: directory, VTSUITE_PROTOCOL_FILTER: String(protocolKinds.indexOf(kind) + 1) },
  });
  if (!stdout.trim()) return null;
  const selected = JSON.parse(stdout) as { path: string; filter: number };
  return { path: selected.path, kind: protocolKinds[selected.filter - 1] ?? kind };
};

export async function createProtocolFile(
  library: ReturnType<typeof createServices>,
  services: { tc?: TelecommandService; tm?: TelemetryService },
  args: Record<string, unknown>,
  signal: AbortSignal,
  pick: PickProtocolPath = pickProtocolPath,
) {
  const access = new LibraryScopeResolver(library);
  const original = await access.forModel(args.modelId, signal);
  const preferredKind = args.resourceKind === 'tm_protocol' ? 'tm_protocol' : 'tc_protocol';
  const folders = original.sources.filter(source => source.type === 'directory');
  const preferred = folders.find(source => source.resourceKind === preferredKind)
    ?? folders.find(source => source.category === '协议与配置');
  const picked = await pick(preferred?.absolutePath ?? original.rootPath ?? '', preferredKind, signal);
  if (!picked) return { status: 'OK', cancelled: true };
  if (!path.isAbsolute(picked.path) || path.extname(picked.path).toLowerCase() !== '.json') {
    throw new RuntimeFailure('INVALID_FORMAT', '请为新协议选择 .json 文件。');
  }
  const scope = await access.forModel(original.modelId, signal);
  const directory = await realpath(path.dirname(picked.path));
  const filename = path.basename(picked.path);
  const absolutePath = path.join(directory, filename);
  const resourceKind = picked.kind === 'tc_protocol' ? 'tc_protocol' : 'tm_protocol';
  const category = typeof args.category === 'string' && args.category ? args.category : '协议与配置';
  // The native picker grants this request its destination. Only the new file
  // is registered in Catalog, and the directory is never published as a source.
  const sourceId = randomUUID();
  scope.sources.push({ id: sourceId, modelId: scope.modelId, type: 'directory', absolutePath: directory, displayName: path.basename(directory), resourceKind, category });
  const destination = { sourceId, relativePath: filename };
  if (picked.kind === 'tc_protocol') {
    if (!services.tc) throw new RuntimeFailure('TC_UNAVAILABLE', '请启用遥控服务后新建遥控协议。');
    return services.tc.createPickedProtocol(destination, { absolutePath, category }, scope, signal);
  }
  if (!services.tm) throw new RuntimeFailure('TM_UNAVAILABLE', '请启用遥测服务后新建遥测协议。');
  const name = path.basename(filename, path.extname(filename));
  const result = picked.kind === 'tm_protocol_set'
    ? await services.tm.request('tm.protocolSet.create', { saveTo: destination, name, overwrite: false }, scope, signal)
    : await services.tm.request('tm.protocol.create', { saveTo: destination, protocol: newTelemetryProtocol({ protocolName: name }), overwrite: false }, scope, signal);
  if (result.status !== 'OK') return result;
  try {
    const source = await library.catalog.register({ modelId: scope.modelId, path: absolutePath, displayName: filename, category, resourceKind }, signal);
    return { status: 'OK', sourceId: source.id, resourceId: resourceId(source.id, ''), path: absolutePath };
  } catch (error) {
    throw new RuntimeFailure('CATALOG_REGISTRATION_PENDING', `协议已保存到 ${absolutePath}，登记失败。请在型号库添加此文件。`, { cause: error instanceof Error ? error.message : String(error) });
  }
}
