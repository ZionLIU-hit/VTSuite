import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import React, { useEffect, useState } from 'react';
import { useTc } from './components.js';
import type { TelecommandController } from './controller.js';
import { Frame } from './modal-frame.js';
import { newZlqCommand, packetPosition, type PacketParameter } from './packet-format.js';
import { fixedHeaderGroups } from './zlq-header-editor-model.js';
import { headerNumber, formatHeaderHex } from './zlq-header.js';
import { applyInjectionFormat, builtinNames, currentProtocol, extractFormat, formatForTarget,
  formatName, type FormatData, type SavedFormat } from './injection-format.js';
import css from './injection-formats.css';

function describe(data: FormatData) {
  if (data.packet_format==='sunwise_control') return controlInfo(data.metadata.sunwise_control);
  const format=data.format, fields=data.parameters;
  const pairs: [string,string][]=[];
  if (data.packet_format==='zlq') {
    const rows=fields.map((field,index)=>({index,fieldId:String(index),field}));
    for (const group of fixedHeaderGroups(rows))
      pairs.push([group.label,group.automatic?'自动计算':group.hex||'未设置']);
    for (const [role,label] of [['service_type','业务类型'],['service_subtype','业务子类型'],['destination_address','目的地址']]) {
      const field=fields.find(f=>f.packet_role===role)!;
      const value=field.input_mode==='fixed'?field.fixed_value:field.initial_value;
      pairs.push([label,formatHeaderHex(headerNumber(field,value),role==='destination_address'?16:8)||'未设置']);
    }
    const checksum=fields.find(f=>f.packet_role==='packet_checksum')!.checksum;
    pairs.push(['包尾校验',checksum.algorithm==='sum'?'16 位字节和':'CK1/CK2'],
      ['校验起点',checksum.start_field==='packet[6]'?'副导头':'包首']);
  } else if (data.packet_format==='tw2') {
    if (format.include_header===false) pairs.push(['TW2 帧头','不生成']);
    else pairs.push(['包识别',format.packet_id],['包序列控制',format.packet_control],['块类型',format.packet_type]);
    pairs.push(['校验长度',format.checksum_bytes+' B']);
  }
  const padding=format.fixed_length?'固定 '+format.fixed_length_bytes+' B':data.metadata.pad_payload_to_even?'奇数补偶':format.auto_reserve?'自动保留':'不填充';
  pairs.push(['填充规则',padding]);
  if (padding!=='不填充') pairs.push(['填充字节',format.fill_byte]);
  for (const f of fields) {
    const pos=packetPosition(f);
    if (pos) pairs.push([(pos==='prefix'?'前缀':'后缀')+' · '+f.name, String(f.fixed_value??'')]);
  }
  return pairs;
}

function controlInfo(c?:PacketParameter): [string,string][] {
  return c ? [['终端',c.node],['功能号',c.function_id],['接口号',c.interface_id],['部件号',c.unit_id],['分帧',c.split_994?'按需分帧':'单帧']] : [];
}

type Action='save'|'rename'|'delete'|'replace'|'apply';
const verbs={save:'保存格式',rename:'重命名',delete:'删除',replace:'更新格式',apply:'应用到草稿'};

export function InjectionFormats({controller:c}:{controller:TelecommandController}) {
  const s=useTc(c), resourceId=s.protocolDraft?.resourceId, model=s.modelId;
  const [current]=useState(()=>{
    try {
      const command=currentProtocol(c);
      try {return {command,layout:extractFormat(command)};}
      catch(e){return {command,error:(e as Error).message};}
    } catch(e){return {error:(e as Error).message};}
  });
  const [id,select]=useState(current.command?'current':'custom');
  const [formats,setFormats]=useState<SavedFormat[]>([]);
  const [revision,setRevision]=useState<string>();
  const [builtin,setBuiltin]=useState<FormatData>();
  const [action,setAction]=useState<Action>();
  const [name,setName]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [loadError,setLoadError]=useState('');
  const [query,setQuery]=useState('');
  const highlight=useSearchHighlight(query);
  const custom=formats.find(item=>'custom:'+item.name===id);
  const layout=id==='current'?current.layout:custom?.layout??(builtin?.packet_format===id?builtin:undefined);
  useEffect(()=>{
    if(!resourceId)return;
    const abort=new AbortController();
    c.request('injection_formats',{action:'list',resourceId},model,abort.signal).then(result=>{
      if (!abort.signal.aborted){setRevision(result.revision);setFormats(result.formats);}
    }).catch(e=>{if(!abort.signal.aborted)setLoadError(e.message);});
    return ()=>abort.abort();
  },[model,resourceId,c]);
  useEffect(()=>{
    if (id!=='tw2' && id!=='zlq' && id!=='custom')return;
    const abort=new AbortController();
    const generator=current.command?.generator_type??'normal';
    c.api('tc.protocol.template',{generatorType:'normal',packetFormat:id},model,abort.signal).then(result=>{
      if (abort.signal.aborted)return;
      if (result.definition?.packet_format!==id) throw Error('内置格式读取失败。');
      setBuiltin(extractFormat(id==='zlq'?newZlqCommand(result.definition,generator):result.definition));
    }).catch(e=>{if(!abort.signal.aborted)setError(e.message);});
    return ()=>abort.abort();
  },[id,c,model,current]);
  const choose=(key:string)=>{select(key);setAction(undefined);setError('');};
  const close=()=>{if(!busy)c.patch({modal:null},model);};
  const start=(kind:Action)=>{setAction(kind);setName(kind==='rename'?custom!.name:'');setError('');};
  const title=id==='current'?'当前协议':custom?.name??builtinNames[id==='zlq'?2:id==='tw2'?1:0];
  const pairs=layout?describe(layout):[];
  const canStore=revision!==undefined && !busy;
  let reason=current.command?'':current.error;
  if (layout && current.command) {
    try {formatForTarget(current.command,layout);} catch(e){reason=(e as Error).message;}
  }
  const confirm=async()=>{
    if (!action||busy)return;
    setError('');
    try {
      if (action==='apply' && layout) {
        applyInjectionFormat(c,layout,s);
        return;
      }
      if (!canStore || !resourceId || revision===undefined) return;
      const key=action==='rename'||action==='save'?formatName(name):custom?.name;
      let next=formats;
      if (action==='save'&&layout&&key) next=[...formats,{name:key,layout}];
      else if (action==='delete'&&custom) next=formats.filter(f=>f!==custom);
      else if (action==='rename'&&custom&&key) next=formats.map(f=>f===custom?{...f,name:key}:f);
      else if (action==='replace'&&custom&&current.layout) next=formats.map(f=>f===custom?{...f,layout:current.layout!}:f);
      else throw Error('所选格式已变化。');
      setBusy(true);
      const result=await c.request('injection_formats',{resourceId,action:'save',revision,formats:JSON.parse(JSON.stringify(next))},model);
      setRevision(result.revision);setFormats(result.formats);setQuery('');
      choose(action==='delete'?(current.command?'current':'custom'):'custom:'+key);
    } catch(e) {setError((e as Error).message);} finally {setBusy(false);}
  };
  const option=(key:string,label:string)=><button type="button" key={key} title={label} aria-pressed={id===key}
    disabled={busy} onClick={()=>choose(key)}>{key.startsWith('custom:') ? highlight(label) : label}</button>;
  const footer=action?<><span>{action==='delete'?'删除“'+title+'”？':action==='replace'?'用当前协议覆盖“'+title+'”？':
    action==='apply'?'替换当前协议的头尾和填充，保留业务字段和接口。':''}</span>
    {(action==='save'||action==='rename')&&<input autoFocus aria-label="格式名称" maxLength={64} value={name} disabled={busy}
      placeholder="输入格式名称" onChange={e=>setName(e.target.value)}
      onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing)void confirm();}}/>}
    <button disabled={busy} onClick={()=>{setAction(undefined);setError('');}}>取消</button>
    <button disabled={busy} className={action==='delete'?'vtc-danger':'vtc-primary'} onClick={()=>void confirm()}>{verbs[action]}</button></>:
    <><span title={current.command?.name}>{current.command?'当前协议 · '+current.command.name:'未选择协议'}</span>
      <button onClick={close}>关闭</button>
      {id==='current'?<button disabled={!canStore||!layout} className="vtc-primary" onClick={()=>start('save')}>另存为格式…</button>:
       <button disabled={!!reason||!layout||!!s.busy} className="vtc-primary" onClick={()=>start('apply')}>应用到当前协议…</button>}</>;
  return <Frame controller={c} onClose={close} wide title="注入格式管理" className="vtc-injection" footer={footer}>
    <style>{css}</style>
    <div className="vtc-injection-body">
      <nav aria-label="注入格式">
        {current.command&&option('current','当前协议')}
        <small>内置格式</small>
        {option('custom',builtinNames[0])}{option('tw2',builtinNames[1])}{option('zlq',builtinNames[2])}
        <small title={s.protocol?.file?.name}>本库格式 · {formats.length}</small>
        {formats.length>5&&<div className="vtc-format-search">
          <input type="search" aria-label="搜索格式" placeholder="搜索格式" value={query} onChange={e=>setQuery(e.target.value)}/>
          <ClearSearch value={query} onClear={()=>setQuery('')} />
        </div>}
        {formats.filter(f=>f.name.toLowerCase().includes(query.trim().toLowerCase())).map(f=>option('custom:'+f.name,f.name))}
        {!formats.length&&<small>{resourceId?'暂无自定义格式':'请先打开协议库'}</small>}
      </nav>
      <section>
        <header><strong>{title}</strong><small>{layout?.packet_format==='sunwise_control'?'旧版封装':layout?.packet_format==='custom'?'自定义':layout?.packet_format.toUpperCase()}</small></header>
        {custom&&!action&&<div className="vtc-injection-actions">
          <button disabled={!canStore} onClick={()=>start('rename')}>重命名</button>
          <button disabled={!canStore||!current.layout} onClick={()=>start('replace')}>用当前协议更新</button>
          <button disabled={!canStore} className="vtc-danger" onClick={()=>start('delete')}>删除</button>
        </div>}
        <dl>{pairs.map(([label,value],index)=><React.Fragment key={index}><dt>{label}</dt><dd title={String(value??'')}>{value??'—'}</dd></React.Fragment>)}</dl>
        {id==='current'&&current.error&&<p>{current.error}</p>}
        {id!=='current'&&reason&&<p>{reason}</p>}
        {loadError&&<p role="alert" className="vtc-form-error">{loadError}</p>}
        {error&&<p role="alert" className="vtc-form-error">{error}</p>}
      </section>
    </div>
  </Frame>;
}
