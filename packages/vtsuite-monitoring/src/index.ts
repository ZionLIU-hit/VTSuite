import type { Context } from '@deepseek-ai/cordis';
import type { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import path from 'node:path';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import { ResourceResolver, sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import { LibraryScopeResolver } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import { createMonitoringTools } from './tools.js';
import { resolveExpectedSavePath, resolveRegisteredImport, resolveRegisteredSavePath } from './native-picker.js';
import { runWinFormsSaveDialog } from './winforms-save-picker.js';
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
      let selectedPath=typeof args.path==='string'&&args.path?args.path:undefined;
      if(!selectedPath){
        const picker=this.ctx.get('vtsuiteLibraryUi') as {request(operation:string,args:Record<string,unknown>,signal:AbortSignal):Promise<unknown>}|undefined;
        if(!picker)throw new RuntimeFailure('PICKER_UNAVAILABLE','原生文件选择器不可用。');
        const picked=await picker.request('pick_file',{},signal) as Record<string,unknown>;
        if(picked.status!=='OK'||typeof picked.path!=='string'||!picked.path)return {status:'OK',cancelled:true};
        selectedPath=picked.path;
      }
      const selected=await resolveRegisteredImport(selectedPath,scope.sources,signal);
      await new ResourceResolver(library.catalog).resolve(selected.resourceId,signal);
      return {status:'OK',...selected};
    }
    if(operation==='pick_save'){
      const scope=await new LibraryScopeResolver(library).forModel(args.modelId,signal);
      if(typeof args.path==='string'&&args.path){const destination=await resolveRegisteredSavePath({sourceId:args.sourceId,path:args.path,filename:args.filename},scope.sources,signal);return {status:'OK',...destination,expectedPath:destination.path};}
      if(process.platform!=='win32')throw new RuntimeFailure('UNSUPPORTED_PLATFORM','当前Host没有原生保存选择器。');
      const source=scope.sources.find(item=>item.id===args.sourceId&&item.type==='directory');
      if(!source)throw new RuntimeFailure('MODEL_LIBRARY_REQUIRED','请选择当前型号已登记的数据目录。');
      const root=await sourceRoot(source,signal);
      const selected=await runWinFormsSaveDialog({initialDirectory:root,filename:path.basename(String(args.filename??'monitor.json')),ownerPid:process.ppid,signal});
      if(!selected)return {status:'OK',cancelled:true};
      const destination=await resolveRegisteredSavePath({sourceId:source.id,path:selected,filename:args.filename},scope.sources,signal);return {status:'OK',...destination,expectedPath:destination.path};
    }
    if(['export','template.export','exportEvents'].includes(operation)&&'expectedPath' in args){
      const saveTo=args.saveTo as Record<string,unknown>|undefined;
      if(!saveTo)throw new RuntimeFailure('INVALID_ARGUMENT','导出请求缺少保存目标。');
      const scope=await new LibraryScopeResolver(library).forModel(args.modelId,signal);
      await resolveExpectedSavePath({sourceId:saveTo.sourceId,relativePath:saveTo.relativePath,expectedPath:args.expectedPath},scope.sources,signal);
      const nativeArgs={...args};delete nativeArgs.expectedPath;
      return JSON.parse(JSON.stringify(await telemetry.forModel('tm.monitor.'+operation,nativeArgs,signal)));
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
