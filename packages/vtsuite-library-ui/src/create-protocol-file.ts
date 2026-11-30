import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { createServices } from '../../vtsuite-library/src/index.js';
import { LibraryScopeResolver } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import type { TelecommandService } from '../../vtsuite-telecommand/src/service.js';
import type { TelemetryService } from '../../vtsuite-telemetry/src/service.js';
import { newTelemetryProtocol } from '../../vtsuite-telemetry/src/protocol-defaults.js';

const protocolKinds = ['tc_protocol', 'tm_protocol', 'tm_protocol_set'] as const;
type ProtocolKind = typeof protocolKinds[number];
type PickProtocolPath = (directory: string, kind: ProtocolKind, signal: AbortSignal, fixedKind?: boolean) => Promise<{ path: string; kind: ProtocolKind } | null>;

const pickProtocolPath: PickProtocolPath = async (directory, kind, signal, fixedKind = protocolKinds.includes(kind)) => {
  if (process.platform !== 'win32') throw new RuntimeFailure('UNSUPPORTED_PLATFORM', '新建协议文件需要 Windows 保存对话框。');
  const script = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
Add-Type -AssemblyName System.Windows.Forms
$picker = New-Object System.Windows.Forms.SaveFileDialog
$picker.Title = '新建协议文件'
$picker.Filter = '遥控协议库 (*.json)|*.json|遥测协议 (*.json)|*.json|遥测协议集 (*.json)|*.json'
$picker.FilterIndex = [int]$env:VTSUITE_PROTOCOL_FILTER
if ($env:VTSUITE_FIXED_PROTOCOL_KIND -eq 'true') {
  $kind = $env:VTSUITE_PROTOCOL_KIND
  if ($kind -eq 'tc_protocol') { $picker.Title = '新建遥控协议库'; $picker.Filter = '遥控协议库 (*.json)|*.json' }
  elseif ($kind -eq 'tm_protocol_set') { $picker.Title = '新建遥测协议集'; $picker.Filter = '遥测协议集 (*.json)|*.json' }
  else { $picker.Title = '新建遥测协议'; $picker.Filter = '遥测协议 (*.json)|*.json' }
  $picker.FilterIndex = 1
}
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
    env: { ...process.env, VTSUITE_PROTOCOL_DIRECTORY: directory, VTSUITE_PROTOCOL_FILTER: String(protocolKinds.indexOf(kind) + 1), VTSUITE_FIXED_PROTOCOL_KIND: String(Boolean(fixedKind)), VTSUITE_PROTOCOL_KIND: kind },
  });
  if (!stdout.trim()) return null;
  const selected = JSON.parse(stdout) as { path: string; filter: number };
  return { path: selected.path, kind: fixedKind ? kind : protocolKinds[selected.filter - 1] ?? kind };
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
  const createSet = args.resourceKind === 'tm_protocol_set';
  const preferredKind = args.resourceKind === 'tm_protocol' || createSet ? 'tm_protocol' : 'tc_protocol';
  const folders = original.sources.filter(source => source.type === 'directory');
  const preferred = folders.find(source => source.resourceKind === preferredKind)
    ?? folders.find(source => source.category === '协议与配置');
  const explicitKind = protocolKinds.includes(args.resourceKind as ProtocolKind);
  const picked = await pick(preferred?.absolutePath ?? original.rootPath ?? '', createSet ? 'tm_protocol_set' : preferredKind, signal, explicitKind);
  if (!picked) return { status: 'OK', cancelled: true };
  if (!path.isAbsolute(picked.path) || path.extname(picked.path).toLowerCase() !== '.json') {
    throw new RuntimeFailure('INVALID_FORMAT', '请为新协议选择 .json 文件。');
  }
  const scope = await access.forModel(original.modelId, signal);
  const directory = await realpath(path.dirname(picked.path));
  const filename = path.basename(picked.path);
  const absolutePath = path.join(directory, filename);
  const kind = createSet ? 'tm_protocol_set' : explicitKind ? preferredKind : picked.kind;
  const resourceKind = kind === 'tc_protocol' ? 'tc_protocol' : 'tm_protocol';
  const category = typeof args.category === 'string' && args.category ? args.category : '协议与配置';
  // The native picker grants this request its destination. Only the new file
  // is registered in Catalog, and the directory is never published as a source.
  const sourceId = randomUUID();
  scope.sources.push({ id: sourceId, modelId: scope.modelId, type: 'directory', absolutePath: directory, displayName: path.basename(directory), resourceKind, category });
  const destination = { sourceId, relativePath: filename };
  if (kind === 'tc_protocol') {
    if (!services.tc) throw new RuntimeFailure('TC_UNAVAILABLE', '请启用遥控服务后新建遥控协议。');
    return services.tc.createPickedProtocol(destination, { absolutePath, category }, scope, signal);
  }
  if (!services.tm) throw new RuntimeFailure('TM_UNAVAILABLE', '请启用遥测服务后新建遥测协议。');
  const name = path.basename(filename, path.extname(filename));
  const result = kind === 'tm_protocol_set'
    ? await services.tm.request('tm.protocolSet.create', { saveTo: destination, name, overwrite: false }, scope, signal)
    : await services.tm.request('tm.protocol.create', { saveTo: destination, protocol: newTelemetryProtocol({ protocolName: name }), overwrite: false }, scope, signal);
  if (result.status !== 'OK') return result;
  return { status: 'OK', sourceId: result.sourceId, resourceId: result.catalogResourceId, path: result.file.path };
}
