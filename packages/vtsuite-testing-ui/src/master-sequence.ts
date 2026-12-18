import type { RouteRule } from '../../vtsuite-telecommand-ui/src/route-defaults.js';
import { SaxesParser } from 'saxes';
import { asJson, makeSpecification, makeStep, withSteps, type Json, type Specification, type Step } from './model.js';
import { initialCommandRoute, type CommandRead } from './command-options.js';

type Fields = Record<string,string>;
type Node = { attr: Fields; bean: string; fields: Fields; issue: string; count: number };
type Binding = { id: string; code: string; vtcNode: string; targetType?: string; defaultInterfaceId?: string };
export type SequenceCatalog = Map<string, Binding[]>;
export type SequenceRow = { index: string; type: string; name: string; timing: string; issue: string; candidates: string; code: string; enabled: boolean };
export type SequencePreview = { rows: SequenceRow[]; draft: Specification; notice: string };

// Main-control resources are read-only. Their complete routing identity and indexed
// payload must both match. Never search for an ordinary BIN with similar contents.
function key(node: string, fn: unknown, port: unknown, unit: unknown, hash: string) {
  return JSON.stringify([node, fn, port, unit, hash.toLowerCase()]);
}
export async function sequenceCatalog(read: CommandRead, signal?: AbortSignal) {
  const catalog: SequenceCatalog = new Map();
  let offset = 0;
  for (;;) {
    signal?.throwIfAborted();
    const page = await read('tc.bin.list', { limit: 500, offset, openedOnly:true }, signal);
    if (!Array.isArray(page.items)) throw Error('无法读取主控指令索引。');
    for (const item of page.items) {
      const row = asJson(item), meta = asJson(row.metadata), ctrl = asJson(meta.vtcControl);
      if (row.exists === false || row.enabled === false || (row.status && row.status !== 'OK') ||
          typeof row.resourceId !== 'string' || !row.resourceId || meta.payloadSemantics !== 'command_payload' ||
          !ctrl.node || ctrl.node !== meta.vtcNode || typeof meta.catalogHash !== 'string') continue;
      const id = key(String(ctrl.node),ctrl.function_id,ctrl.interface_id,ctrl.unit_id,meta.catalogHash);
      const candidates = catalog.get(id) ?? [];
      if (!candidates.some(x=>x.id===row.resourceId)) candidates.push({ id:row.resourceId,
        vtcNode: String(ctrl.node), ...(typeof meta.targetType === 'string' && { targetType: meta.targetType }),
        defaultInterfaceId: typeof meta.defaultInterfaceId === 'string' ? meta.defaultInterfaceId : undefined,
        code:String(meta.commandCode || meta.sourceCommandId || meta.commandName || row.resourceId) });
      catalog.set(id,candidates);
    }
    if (page.nextOffset == null) return catalog;
    if (typeof page.nextOffset !== 'number' || !Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset || !page.items.length)
      throw Error('主控指令分页异常。');
    offset = page.nextOffset;
  }
}

// .ts here is an XML document, never a script. Stream over large CRDS groups
// without retaining their variable tables, local paths or embedded files.
async function parse(file: Blob, progress?: (percent:number)=>void, signal?:AbortSignal) {
  if (file.size > 256 * 1024 * 1024) throw Error('单个主控序列不能超过 256 MB。');
  const parser = new SaxesParser({ xmlns:false });
  const nodes:Node[] = [];
  let depth = 0, current:Node | undefined, field = '';
  parser.on('doctype',()=>{throw Error('主控序列禁止包含 DTD。');});
  parser.on('opentag',({name, attributes})=>{
    if (++depth > 64) throw Error('主控序列嵌套过深。');
    if (depth === 1 && name !== 'SequenceFileBean') throw Error('请选择主控软件导出的 .ts 序列文件。');
    if (depth === 2) {
      if (name !== 'NodeXmlBean') throw Error('主控序列含未知顶层元素。');
      if (nodes.length >= 10000) throw Error('单份细则最多包含 10000 步。');
      const attr:Fields = Object.create(null);
      for (const k of ['Index','DelayTime','FailHandleType','ExecuteType','IsEnabled','Name','Type','IsParallel'])
        attr[k] = (attributes[k] ?? '').trim().slice(0,240);
      current = { attr, bean:'', fields:Object.create(null), issue:'', count:0 };
      nodes.push(current);
    } else if (current && depth === 3) {
      if (current.bean) { current.issue='复合节点须拆分'; return; }
      current.bean = name;
      for (const [k,v] of Object.entries(attributes)) {
        if (['DataStr','RunType','Param1','Param2','Param3','BuJianId','GongNengId','IsSelected','Bus','DelayTime'].includes(k)) {
          if (v.length > 4096) current.issue = '节点数据过长';
          current.fields[k] = v.slice(0,4096);
        }
      }
    } else if (current && depth === 4 && current.bean === 'TeleControlBusItemXmlBean') {
      if (Object.hasOwn(current.fields,name)) current.issue='重复字段';
      field = name;
      current.fields[name] = '';
    } else if (current && ['TC','TeleCmdBus'].includes(current.attr.Type)) current.issue='未知节点结构';
    if (current && name === 'MCZdyItems') current.count++;
  });
  function text(s:string) {
    if (current && depth === 4 && field) {
      const v = current.fields[field] + s;
      if (v.length > 4096) current.issue = '节点数据过长';
      current.fields[field] = v.slice(0,4096);
    } else if (depth <= 2 && s.trim()) throw Error('序列结构无效。');
  }
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag',()=>{
    if (depth===4) field='';
    if (depth===2) current=undefined;
    depth--;
  });
  const decoder = new TextDecoder('utf-8',{fatal:true});
  const size = 256 * 1024;
  let percent = 0;
  for(let start=0; start<file.size; start+=size) {
    signal?.throwIfAborted();
    const chunk = await file.slice(start,start+size).arrayBuffer();
    parser.write(decoder.decode(chunk,{stream:true}));
    const done = Math.floor(Math.min(start+size,file.size)/file.size*100);
    if (done!==percent) { progress?.(done); percent=done; }
  }
  parser.write(decoder.decode()).close();
  if (!nodes.length) throw Error('序列中没有可导入的节点。');
  return nodes;
}

const digits = (v:string) => /^\d+$/.test(v) && Number.isSafeInteger(Number(v));
async function identity(n:Node) {
  const f = n.fields;
  if (f.IsSelected !== 'true' || f.DelayTime !== '0') return;
  const bus = n.attr.Type === 'TeleCmdBus' && n.bean === 'TeleControlBusItemXmlBean';
  const tc = n.attr.Type === 'TC' && n.bean === 'TCGridItemXmlBean';
  if (bus) {
    if (f.Bus !== 'A' || f.Direction !== 'BCRT' || f.DisplayDirection !== '5459' ||
        f.IsHighLowChange !== '否' || f.ValueType !== '手动输入' ||
        ![f.ModelAddress,f.RtAddr,f.SaAddr].every(digits) || +f.RtAddr>31 || +f.SaAddr>31) return;
  } else if (!tc || f.RunType !== '前置站VX' || f.Param2 || f.Param3 ||
    ![f.BuJianId,f.GongNengId,f.Param1].every(digits)) return;
  const hex = (bus ? f.Value : f.DataStr)?.replace(/\s/g,'');
  if (!hex || !/^(?:[\da-f]{2})+$/i.test(hex)) return;
  const bytes = new Uint8Array([...(bus?[0,+f.RtAddr,+f.SaAddr]:[]),...hex.match(/../g)!.map(b=>parseInt(b,16))]);
  const digest = await crypto.subtle.digest('SHA-256',bytes);
  const hash = Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
  return bus ? key('VXWORKBB',5459,+f.ModelAddress,0,hash) : key('VXWORK',+f.BuJianId,+f.GongNengId,+f.Param1,hash);
}

export async function previewSequence(file:File, model:string, name:string, read?:CommandRead, progress?:(percent:number)=>void,
    signal?:AbortSignal, interfaces?:Json[], rules?:RouteRule[]):Promise<SequencePreview> {
  const nodes = await parse(file,progress,signal);
  let catalog:SequenceCatalog = new Map(), notice='';
  if (read) {
    try { catalog=await sequenceCatalog(read,signal); }
    catch { signal?.throwIfAborted(); notice='指令索引读取失败，保留未绑定步骤。'; }
  }
  const rows:SequenceRow[] = [], steps:Step[] = [];
  for (const n of nodes) {
    signal?.throwIfAborted();
    const a=n.attr, f=n.fields, disabled=a.IsEnabled==='false';
    const timed=a.ExecuteType==='定时执行', interval=a.ExecuteType==='间隔执行';
    const valid=digits(a.DelayTime) && +a.DelayTime <= 2147483647;
    const index=a.Index || '?', type=a.Type || '未知', title=a.Name || type+' '+index;
    const timing=(a.ExecuteType||'时序未知')+' '+(a.DelayTime||'?')+' ms';
    const problem=n.issue || (a.IsEnabled!=='true'?'启用标识异常':
      a.IsParallel!=='false'?'并行或未知调度':a.FailHandleType!=='停止序列'?'失败策略需核对':
      !valid || !(timed||interval)?'时序需核对':'');
    const fingerprint=disabled || problem ? undefined : await identity(n);
    const found=fingerprint ? catalog.get(fingerprint) ?? [] : [];
    const binding=found.length===1 ? found[0] : undefined;
    const issue=disabled?'已禁用，保留说明':problem || (!fingerprint?'需手动配置':found.length>1?'多个候选':!binding?'未匹配':'');
    const candidates=found.length>1
      ? found.slice(0,4).map(c=>c.code).join('、')+(found.length>4?' 等 '+found.length+' 条':'') : '';
    const row={index,type,name:title,timing,issue,candidates,code:binding?.code??'',enabled:!disabled};
    rows.push(row);
    const step=makeStep(disabled?'TEXT':'COMMAND');
    step.step_name=title;
    const raw=f.Value || f.DataStr;
    step.description=['主控 #'+index,type,timing,a.FailHandleType,a.IsParallel==='true'?'并行':'',
      n.count?n.count+' 项底表参数，请从原文件核对':'',raw?'原码 '+raw.slice(0,128)+(raw.length>128?'…':''):'',
      binding?binding.code+'（主控只读）':issue,candidates].filter(Boolean).join(' · ');
    if(!disabled) {
      const delay=valid?+a.DelayTime:0;
      step.dispatch={ mode:delay?'DELAY':'IMMEDIATE',anchor:interval && steps.some(s=>s.step_kind==='COMMAND')?'PREVIOUS_STEP':'TEST_STARTED',delay_ms:delay };
      // An empty BIN reference blocks preflight. A matched main-control BIN
      // remains subject to VtcBinPolicy. Never invent an executable fallback.
      step.payload={dispatch_mode:'FIXED',command_source:'bin',bin_resource_id:binding?.id??'',
        ...(binding ? initialCommandRoute(binding, interfaces, rules) : { interface_id:'' })};
    }
    steps.push(step);
  }
  if(!rows.some(r=>r.enabled)) throw Error('序列未包含启用的节点。');
  const draft=withSteps(makeSpecification(model,name.trim()||file.name.replace(/\.ts$/i,'')),steps);
  return {draft,rows,notice};
}
