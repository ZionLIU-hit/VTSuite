import { packetPosition, reusePacketLayout, type PacketParameter } from './packet-format.js';
import { serviceRoles } from './zlq-header.js';
import type { TelecommandController, TcState } from './controller.js';

export type FormatData = ReturnType<typeof reusePacketLayout>;
export type SavedFormat = { name: string; layout: FormatData };
export const builtinNames = ['空白协议','TW2 标准模板','ZLQ 标准模板'];

export function formatName(input: string) {
  const name=input.trim();
  if (!name || name.length>64 || /[\u0000-\u001f]/.test(name)) throw Error('请输入 1 至 64 个字符的格式名称。');
  return name;
}

function checkProtocol(command: PacketParameter) {
  if (command.metadata?.scene_template || command.metadata?.sunwise_control) throw Error('场景和旧主控指令保留原始数据布局。');
  if (command.binary_passthrough || command.metadata?.xlsx_packet_pending || Object.keys(command.plugin_config ?? {}).length)
    throw Error('当前协议不支持复用注入格式。');
}

// A format never carries the source command, routing, generator or business parameters.
export function extractFormat(command: PacketParameter): FormatData {
  // Recognize saved legacy layouts when opening a library, without copying transport settings into new formats.
  if (command.packet_format==='sunwise_control' && !command.command_id) {
    const c=command.metadata?.sunwise_control;
    const valid=(n:unknown,max:number)=>typeof n==='number' && Number.isInteger(n) && n>=0 && n<=max;
    if (!c || !['VXWORK','VXWORKB','VXWORKBB','VXWORKC'].includes(c.node) ||
        !valid(c.function_id,65535) || !valid(c.interface_id,65535) || !valid(c.unit_id,255) ||
        (c.split_994!==undefined && typeof c.split_994!=='boolean') || command.binary_passthrough)
      throw Error('主控协议的终端或注入格式无效。');
    const {node,function_id,interface_id,unit_id,split_994=false}=c;
    return {packet_format:'sunwise_control',format:{},parameters:[],
      metadata:{sunwise_control:{node,function_id,interface_id,unit_id,split_994}}};
  }
  checkProtocol(command);
  const raw=command.command_packet_template?.compiled_format ?? command.format;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('当前协议没有可用的报文设置。');
  const attributes=['packet_id','packet_control','packet_type','include_header','auto_reserve','fixed_length',
    'fixed_length_bytes','fill_byte','checksum_bytes','packet_format'];
  const format=Object.fromEntries(attributes.filter(k=>Object.hasOwn(raw,k)).map(k=>[k,raw[k]]));
  const packet_format=command.packet_format ?? format.packet_format ?? 'tw2';
  const fields: PacketParameter[]=command.parameters ?? [];
  if (!Array.isArray(fields)) throw Error('报文格式字段无效。');
  const parameters=fields.filter(f=>(packet_format==='zlq' && f.packet_role) || packetPosition(f));
  const layout=reusePacketLayout({parameters:[]},{format,packet_format,parameters,metadata:command.metadata});
  if (packet_format==='zlq') {
    const checksum=layout.parameters.find(f=>f.packet_role==='packet_checksum');
    if (!['sum','ck1_ck2'].includes(checksum?.checksum?.algorithm)) throw Error('请先配置包尾校验。');
  } else if (packet_format==='tw2' && format.include_header!==false && ![format.packet_id,format.packet_control].every(v=>/^[0-9a-f]{4}$/i.test(String(v??'').replace(/\s/g,'')))) {
    throw Error('请先填写有效的 TW2 包识别和包序列控制。');
  }
  return layout;
}

export function formatForTarget(target: PacketParameter, source: FormatData) {
  if (source.packet_format==='sunwise_control') throw Error('旧版主控封装参数请在保存指令时设置。');
  checkProtocol(target);
  const layout=reusePacketLayout(target,extractFormat(source));
  // Shared lookup dictionaries belong to the library, not to an older snapshot.
  for (const role of serviceRoles) {
    const field=layout.parameters.find(p=>p.packet_role===role);
    if (!field) continue;
    const previous=target.parameters?.find((p: PacketParameter)=>p.packet_role===role);
    if (previous?.metadata?.header_options_configured) {
      for (const key of ['input_options','enum_entries','enum']) {
        if (previous[key]===undefined) delete field[key];
        else field[key]=structuredClone(previous[key]);
      }
    }
    field.metadata={...field.metadata,header_options_configured:previous?.metadata?.header_options_configured===true};
  }
  if (layout.packet_format!=='zlq') delete layout.metadata.zlq_memory_layout;
  if (layout.metadata.zlq_memory_layout) Object.assign(layout.format,{fixed_count:0,fixed_length:false,fixed_length_bytes:0,auto_reserve:false});
  return layout;
}

export function currentProtocol(controller: TelecommandController) {
  const state=controller.getSnapshot();
  if (!state.commandId || !state.definition || !state.protocolDraft) throw Error('请先选择一条遥控协议。');
  const id=String(state.commandPatch.command_id ?? state.commandId).trim();
  const command=controller.snapshotForExport().commands.find(c=>c.command_id===id);
  if (!command) throw Error('当前协议已移除。');
  return command;
}

export function applyInjectionFormat(controller: TelecommandController, source: FormatData, expected: TcState) {
  const s=controller.getSnapshot();
  if (s.busy || s.modelId!==expected.modelId || s.protocolDraft!==expected.protocolDraft || s.commandId!==expected.commandId ||
      s.modal!==expected.modal || s.externalChange) throw Error('协议已变化，请重新打开注入格式管理。');
  const target=currentProtocol(controller);
  const layout=formatForTarget(target,source);
  const parameters=layout.parameters;
  const ids=[...(s.fieldIdsByCommand[s.commandId]??[]).filter((_,i)=>!s.removed.includes(i)), ...s.addedFieldIds];
  const identity=(f:PacketParameter)=>f.packet_role?'role:'+f.packet_role:'field:'+f.name;
  const prior=new Map<string,string>(target.parameters.map((f:PacketParameter,i:number)=>[identity(f),ids[i]]));
  const fieldIds=parameters.map(f=>prior.get(identity(f))??crypto.randomUUID());
  const fields=parameters.slice(0,200).map((field,index)=>({index,fieldId:fieldIds[index],field}));
  const definition:PacketParameter={...target,...layout};
  if (target.command_packet_template)
    definition.command_packet_template={...target.command_packet_template,compiled_format:structuredClone(layout.format)};
  controller.patch({
    commandPatch:{...s.commandPatch,...layout},definition,fields,originalFields:Object.fromEntries(parameters.map((f,i)=>[i,f])),
    fieldIdsByCommand:{...s.fieldIdsByCommand,[s.commandId]:fieldIds},fieldCount:parameters.length,fieldMatchedCount:parameters.length,
    fieldQuery:'',highlightedField:undefined,nextFieldOffset:parameters.length>fields.length?fields.length:undefined,
    edits:{},removed:[],added:[],addedFieldIds:[],dirty:true,preview:undefined,previewStale:true,
    page:'edit',mode:'protocol',protocolTab:'edit',modal:null,error:'',notice:'注入格式已应用到当前协议草稿。',
  },s.modelId);
}
