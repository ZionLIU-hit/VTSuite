import type { Context } from '@deepseek-ai/cordis';
import type { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { access, realpath } from 'node:fs/promises';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import { inspectSourcePath } from '../../vtsuite-library/src/catalog/catalog.js';
import { ResourceResolver, resourceId, sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import { LibraryScopeResolver } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import { createMonitoringTools } from './tools.js';
import type { TelemetryService } from '../../vtsuite-telemetry/src/service.js';
import type {} from '../../vtsuite-telemetry/src/index.js';
import type {} from '../../vtsuite-runtime-host/src/index.js';
import { runtimeErrorResult } from '../../vtsuite-runtime-host/src/access.js';
import { monitoringRemote } from './remote.js';
export const name='vtsuite-monitoring';
export const inject=['typert','vtsuiteTelemetry','vtsuiteLibraryUi','tools'];
export class MonitoringGateway extends TypertRemoteService {
  static inject=inject;
  constructor(ctx:Context){super(ctx,'vtsuiteMonitoringUi',{namespace:'vtsuiteMonitoring'});(ctx.typert as TypertRegistry).register({package:monitoringRemote.package,face:'host',schemas:[],model:{services:[],events:[],objects:[]},invocations:monitoringRemote.descriptors});}
  @Remote
  async request(operation:string,args:Record<string,unknown>,signal:AbortSignal){try{
    const telemetry=this.ctx.vtsuiteTelemetry,library=telemetry.library;
    if(operation==='pick_import'){
      const scope=await new LibraryScopeResolver(library).forModel(args.modelId,signal);
      const picker=this.ctx.get('vtsuiteLibraryUi') as {request(operation:string,args:Record<string,unknown>,signal:AbortSignal):Promise<unknown>}|undefined;
      if(!picker)throw new RuntimeFailure('PICKER_UNAVAILABLE','原生文件选择器不可用。');
      const picked=typeof args.path==='string'?{status:'OK',path:args.path}:await picker.request('pick_file',{},signal) as Record<string,unknown>;
      if(picked.status!=='OK'||typeof picked.path!=='string'||!picked.path)return {status:'OK',cancelled:true};
      const selected=await inspectSourcePath(picked.path,signal);if(selected.type!=='file')throw new RuntimeFailure('FORMAT_UNSUPPORTED','请选择监视准则或模板 JSON 文件。');
      const actual=await realpath(selected.absolutePath);
      if(path.extname(actual).toLowerCase()!=='.json')throw new RuntimeFailure('FORMAT_UNSUPPORTED','监视准则和模板文件必须为 JSON 格式。');
      for(const source of scope.sources){
        let root:string;try{root=await sourceRoot(source,signal);}catch{continue;}
        const relative=path.relative(root,actual),inside=relative===''||(!path.isAbsolute(relative)&&relative!=='..'&&!relative.startsWith('..'+path.sep));
        if(source.type==='file'?actual===root:inside&&relative!==''){
          const id=resourceId(source.id,source.type==='file'?'':relative.replaceAll('\\','/'));
          await new ResourceResolver(library.catalog).resolve(id,signal);
          return {status:'OK',resourceId:id,sourceName:path.basename(actual)};
        }
      }
      throw new RuntimeFailure('REGISTRATION_REQUIRED','所选文件不在当前型号已登记的资源范围内；请先在型号库登记该文件或其所在目录。');
    }
    if(operation==='pick_save'){
      if(process.platform!=='win32')throw new RuntimeFailure('UNSUPPORTED_PLATFORM','此平台无法打开 Windows 保存对话框。');
      const scope=await new LibraryScopeResolver(library).forModel(args.modelId,signal);
      const source=scope.sources.find(item=>item.id===args.sourceId&&item.type==='directory');
      if(!source)throw new RuntimeFailure('MODEL_LIBRARY_REQUIRED','请选择当前型号已登记的数据目录。');
      const root=await sourceRoot(source,signal),script="[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); Add-Type -AssemblyName System.Windows.Forms; $picker=New-Object System.Windows.Forms.SaveFileDialog; $picker.Title='导出状态监视数据'; $picker.Filter='JSON (*.json)|*.json|JSON Lines (*.jsonl)|*.jsonl|所有文件 (*.*)|*.*'; $picker.AddExtension=$false; $picker.OverwritePrompt=$false; $picker.InitialDirectory=$env:VTSUITE_PICK_SAVE_DIR; $picker.FileName=$env:VTSUITE_PICK_SAVE_NAME; $owner=New-Object System.Windows.Forms.Form; $owner.TopMost=$true; $owner.ShowInTaskbar=$false; $owner.Opacity=0; $owner.Show(); try{if($picker.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK){[Console]::Write($picker.FileName)}}finally{$picker.Dispose();$owner.Dispose()}";
      const result=await promisify(execFile)('powershell.exe',['-NoProfile','-STA','-Command',script],{windowsHide:true,signal,encoding:'utf8',env:{...process.env,VTSUITE_PICK_SAVE_DIR:root,VTSUITE_PICK_SAVE_NAME:path.basename(String(args.filename??'monitor.json'))}});
      const selected=result.stdout.trim();if(!selected)return {status:'OK',cancelled:true};
      const parent=await realpath(path.dirname(selected)),relative=path.relative(root,path.join(parent,path.basename(selected)));
      if(path.isAbsolute(relative)||relative==='..'||relative.startsWith('..'+path.sep)||!relative)throw new RuntimeFailure('OUTSIDE_REGISTERED_SCOPE','请将文件保存在所选的当前型号登记目录内。');
      try{await access(path.join(parent,path.basename(selected)));throw new RuntimeFailure('FILE_EXISTS','目标文件已存在；请在保存对话框中选择新文件名。');}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      return {status:'OK',sourceId:source.id,relativePath:relative.replaceAll('\\','/')};
    }
    return JSON.parse(JSON.stringify(await telemetry.forModel('tm.monitor.'+operation,args,signal)));
  }catch(error){return runtimeErrorResult(error,signal);}}
}
export function apply(ctx:Context){
  ctx.plugin(MonitoringGateway);
  const telemetry=ctx.get('vtsuiteTelemetry') as TelemetryService;
  for(const tool of createMonitoringTools(telemetry,async input=>{
    const approval=ctx.get('approval') as unknown as {request(input:{agent:NonNullable<ToolRunContext['agent']>;toolName:string;callId:ToolRunContext['callId'];reason:string;signal:AbortSignal}):Promise<string>}|undefined;
    if(!approval)return false;
    return await approval.request(input)==='allowed-once';
  }))ctx.tools.register(tool);
}
