import type { Context } from '@deepseek-ai/cordis';
import type { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import type {} from '../../vtsuite-telemetry/src/index.js';
import { runtimeErrorResult } from '../../vtsuite-runtime-host/src/access.js';
import { monitoringRemote } from './remote.js';
export const name='vtsuite-monitoring';
export const inject=['typert','vtsuiteTelemetry'];
export class MonitoringGateway extends TypertRemoteService {
  static inject=inject;
  constructor(ctx:Context){super(ctx,'vtsuiteMonitoringUi',{namespace:'vtsuiteMonitoring'});(ctx.typert as TypertRegistry).register({package:monitoringRemote.package,face:'host',schemas:[],model:{services:[],events:[],objects:[]},invocations:monitoringRemote.descriptors});}
  @Remote
  async request(operation:string,args:Record<string,unknown>,signal:AbortSignal){try{return JSON.parse(JSON.stringify(await this.ctx.vtsuiteTelemetry.forModel('tm.monitor.'+operation,args,signal)));}catch(error){return runtimeErrorResult(error,signal);}}
}
export function apply(ctx:Context){ctx.plugin(MonitoringGateway);}
