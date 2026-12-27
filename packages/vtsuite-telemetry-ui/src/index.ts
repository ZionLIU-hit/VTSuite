import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import type { DirectoryPicker } from '@deepseek-ai/dsh-host-directory-picker';
import type { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import type { TelemetryService } from '../../vtsuite-telemetry/src/service.js';
import { inspectSourcePath } from '../../vtsuite-library/src/catalog/catalog.js';
import { isProtocolDirectory } from '../../vtsuite-library/src/resource-kinds.js';
import { resourceId, sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import { LibraryScopeResolver, runtimeErrorResult } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { importProtocolBatch, importWorkbookFolder, exportPacketWorkbooks } from './batch-host.js';
import { telemetryRemote } from './remote.js';

async function pickWorkbookFolder(ctx: Context, signal: AbortSignal) {
  const picker = (ctx.get('directoryPicker') as DirectoryPicker | undefined)?.capability();
  if (picker?.kind === 'native') return picker.pick(signal);
  if (process.platform !== 'win32') throw new RuntimeFailure('PICKER_UNAVAILABLE', '原生文件夹选择器不可用。');
  const script = `
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
    Add-Type -AssemblyName System.Windows.Forms
    $picker = New-Object System.Windows.Forms.FolderBrowserDialog
    $picker.Description = '导入所选文件夹中的 XLSX 分包（不含子文件夹）'
    $picker.ShowNewFolderButton = $false
    $owner = New-Object System.Windows.Forms.Form
    $owner.TopMost = $true
    $owner.ShowInTaskbar = $false
    $owner.Opacity = 0
    $owner.Show()
    try {
      if ($picker.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
        [Console]::Write($picker.SelectedPath)
      }
    } finally { $picker.Dispose(); $owner.Dispose() }
  `;
  const result = await promisify(execFile)('powershell.exe', ['-NoProfile', '-STA', '-Command', script],
    { windowsHide: true, signal, encoding: 'utf8' });
  return result.stdout || null;
}

export const name = 'vtsuite-telemetry-ui';
export const inject = ['typert', 'vtsuiteLibrary', 'vtsuiteTelemetry'];
export class TelemetryGateway extends TypertRemoteService {
  static inject = inject;
  constructor(ctx: Context) { super(ctx, 'vtsuiteTelemetryUi', { namespace: 'vtsuiteTm' }); (ctx.typert as TypertRegistry).register({ package: telemetryRemote.package, face: 'host', schemas: [], model: { services: [], events: [], objects: [] }, invocations: telemetryRemote.descriptors }); }
  @Remote
  async request(operation: string, args: Record<string, unknown>, signal: AbortSignal) {
    try {
      const library = this.ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>;
      const service = this.ctx.get('vtsuiteTelemetry') as TelemetryService | undefined;
      if (!service) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', '遥测服务未启用，请检查工作台配置。');
      if (operation === 'status') return JSON.parse(JSON.stringify(await service.status()));
      if (operation === 'pending_pages') return { status: 'OK', pages: await service.pendingPages() };
      if (operation === 'restart') return JSON.parse(JSON.stringify(await service.restartForOperator()));
      if (operation === 'recover_recordings') return await service.recoverRecordings(args.modelId, signal);
      if (operation === 'synchronize') return JSON.parse(JSON.stringify(await service.synchronize(args, signal)));
      const access = new LibraryScopeResolver(library), scope = await access.forModel(args.modelId, signal);
      if (operation === 'export_packet_workbooks') return await exportPacketWorkbooks(service, scope, args, signal);
      if (operation === 'pick_import_protocol' && args.folder === true) {
        const folder = await pickWorkbookFolder(this.ctx, signal);
        if (!folder) return { status: 'OK' };
        return JSON.parse(JSON.stringify(await importWorkbookFolder(service, scope, folder, signal)));
      }
      if (operation === 'pick_path' || operation === 'pick_import_protocol' || operation === 'pick_protocol_source') {
        const picker = this.ctx.get('vtsuiteLibraryUi') as { request(operation: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> } | undefined;
        if (!picker) throw new RuntimeFailure('PICKER_UNAVAILABLE', '原生文件选择器不可用。');
        const picked = await picker.request('pick_file', operation === 'pick_import_protocol' ? { purpose: args.workbookOnly ? 'tm-packet' : 'tm-import-batch' } : {}, signal) as { status: string; path?: string; paths?: string[] };
        if (operation === 'pick_protocol_source') {
          if (picked.status !== 'OK' || !picked.path) return picked;
          const source = await inspectSourcePath(picked.path, signal);
          if (source.type !== 'file')
            throw new RuntimeFailure('SOURCE_FORMAT_UNSUPPORTED', '请选择普通遥测协议文件。原始 XLSX、XML、LZP、DOCX 或 XLS 请先通过导入流程保存为正式协议。');
          return JSON.parse(JSON.stringify(await service.authorizePickedProtocolSource(scope, source.absolutePath, signal)));
        }
        if (operation === 'pick_path' || picked.status !== 'OK' || !picked.path) return picked;
        if (!args.workbookOnly && picked.paths && picked.paths.length > 1)
          return JSON.parse(JSON.stringify(await importProtocolBatch(service, scope, picked.paths, signal)));
        const source = await inspectSourcePath(picked.path, signal);
        if (args.workbookOnly && !/\.xlsx$/i.test(source.absolutePath)) throw new RuntimeFailure('FORMAT_UNSUPPORTED', '请选择 .xlsx 分包文件。');
        if (source.type !== 'file' || !/\.(json|xml|lzp|docx|xls|xlsx)$/i.test(source.absolutePath)) throw new RuntimeFailure('FORMAT_UNSUPPORTED', '请选择 JSON、XLSX、XML、LZP、DOCX 或 XLS 遥测协议文件。');
        const result = await service.importPickedProtocol(scope, source.absolutePath, signal);
        return JSON.parse(JSON.stringify({ ...result, sourceName: path.basename(source.absolutePath) }));
      }
      if (operation === 'pick_save_protocol') {
        if (process.platform !== 'win32') throw new RuntimeFailure('UNSUPPORTED_PLATFORM', '此平台无法打开 Windows 保存对话框。');
        const directories = scope.sources.filter(source => isProtocolDirectory(source, 'tm_protocol'));
        const preferred = directories.find(source => source.id === args.sourceId) ?? directories[0];
        if (!preferred) throw new RuntimeFailure('MODEL_LIBRARY_REQUIRED', '请先在型号库登记遥测协议目录。');
        const directory = await sourceRoot(preferred, signal);
        const script = "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); Add-Type -AssemblyName System.Windows.Forms; $picker=New-Object System.Windows.Forms.SaveFileDialog; $picker.Title='保存导入协议'; $picker.Filter='JSON (*.json)|*.json'; $picker.DefaultExt='json'; $picker.AddExtension=$true; $picker.OverwritePrompt=$false; $picker.InitialDirectory=$env:VTSUITE_PICK_SAVE_DIR; $picker.FileName=$env:VTSUITE_PICK_SAVE_NAME; $owner=New-Object System.Windows.Forms.Form; $owner.TopMost=$true; $owner.ShowInTaskbar=$false; $owner.Opacity=0; $owner.Show(); try{if($picker.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK){[Console]::Write($picker.FileName)}}finally{$picker.Dispose();$owner.Dispose()}";
        const result = await promisify(execFile)('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
          windowsHide: true, signal, encoding: 'utf8', env: { ...process.env, VTSUITE_PICK_SAVE_DIR: directory,
            VTSUITE_PICK_SAVE_NAME: path.basename(String(args.filename ?? 'telemetry.json')) },
        });
        const selected = result.stdout.trim();
        if (!selected) return { status: 'OK' };
        const parent = await realpath(path.dirname(selected));
        for (const source of directories) {
          let root: string; try { root = await sourceRoot(source, signal); } catch { continue; }
          const relative = path.relative(root, path.join(parent, path.basename(selected)));
          if (relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
            return { status: 'OK', sourceId: source.id, relativePath: relative.replaceAll('\\', '/') };
          }
        }
        throw new RuntimeFailure('OUTSIDE_REGISTERED_SCOPE', '请保存到当前型号已登记的遥测协议目录。');
      }
      if (operation === 'resolve_path') {
        const selected = await inspectSourcePath(args.path, signal), actual = await realpath(selected.absolutePath);
        for (const source of scope.sources) {
          let root: string; try { root = await sourceRoot(source, signal); } catch { continue; }
          const relative = path.relative(root, actual), same = relative === '', inside = same || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
          if (source.type === 'file' ? same : inside) return { status: 'OK', resourceId: resourceId(source.id, source.type === 'file' ? '' : relative.replaceAll('\\', '/')), path: selected.absolutePath };
        }
        return { status: 'REGISTRATION_REQUIRED', path: selected.absolutePath, message: '文件尚未登记到当前型号。登记后原位引用，不移动原文件。' };
      }
      if (operation === 'locate') { access.checkReferences(scope, args); return await library.native.locate(String(args.resourceId), true, signal); }
      if (operation === 'api') return JSON.parse(JSON.stringify(await service.forModel(String(args.method), args, signal)));
      throw new RuntimeFailure('METHOD_NOT_FOUND', '未知遥测界面操作。');
    } catch (error) { return runtimeErrorResult(error, signal); }
  }
}
export function apply(ctx: Context) { ctx.plugin(TelemetryGateway); }
