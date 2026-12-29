import { ParameterPages } from './parameter-pages.js';
import { toMemoryOperations } from '../../vtsuite-telecommand-ui/src/workspace-actions.js';
import React, { useEffect, useRef, useState } from 'react';
import type { Json, Payload } from './model.js';
import type { TcRead } from './command-fields.js';
import type { ResourceChoice } from './step-editor.js';

export const commandKinds = [
  ['protocol_command','协议指令'], ['parameter_injection','参数注入'], ['telemetry_replacement','遥测替换'],
  ['bin','BIN'], ['memory_write','内存修改'],
] as [string,string][];

export function DraftValue({ label, value, change }: { label:string; value:unknown; change(v:unknown):void }) {
  const [text,setText] = useState<string>();
  const numeric=useRef(typeof value==='number');
  const structured = value !== null && typeof value === 'object';
  if (typeof value === 'boolean') return <select aria-label={label} value={String(value)}
    onChange={e=>change(e.target.value==='true')}><option>true</option><option>false</option></select>;
  const display = structured ? JSON.stringify(value) : String(value ?? '');
  return <input aria-label={label} title={display} placeholder="取值" spellCheck={false} value={text ?? display}
    onFocus={()=>{numeric.current=typeof value==='number'}} onBlur={()=>setText(undefined)} onChange={event=>{
      const raw = event.target.value;
      if (structured) {
        setText(raw);
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed==='object' && Array.isArray(parsed)===Array.isArray(value)) change(parsed);
        } catch { /* Keep the last complete structured value while editing. */ }
      } else {
        setText(raw);
        change(numeric.current && raw.trim() && Number.isFinite(Number(raw)) ? Number(raw) : raw);
      }
    }}/>;
}

export function DraftFields({values,change,header=false,allowAdd=false}:{
  values:Json; change(v:Json):void; header?:boolean; allowAdd?:boolean;
}) {
  const [field,setField]=useState('');
  const [adding,setAdding]=useState(false);
  const keys=Object.keys(values);
  const add=()=>{
    const key=field.trim();
    if(!key || Object.hasOwn(values,key)) return;
    change({...values,[key]:''});setField('');setAdding(false);
  };
  if (!keys.length && !allowAdd) return null;
  return <section className="vt-draft-section" aria-label={header?'指令头':'指令参数'}>
    <ParameterPages className="vt-draft-grid" fields={keys.map(name=>({name}))}
      append={allowAdd && (adding ? <div className="vt-draft-add">
        <input autoFocus placeholder={header?'指令头字段名':'新参数名'} aria-label={header?'指令头字段名':'新参数名'} value={field}
          onKeyDown={e=>{
            if(e.key==='Enter'){e.preventDefault();add()}
            if(e.key==='Escape'){e.stopPropagation();setField('');setAdding(false)}
          }} onChange={e=>setField(e.target.value)}/>
        <button type="button" disabled={!field.trim()||Object.hasOwn(values,field.trim())} onClick={add}>添加</button>
        <button type="button" onClick={()=>{setField('');setAdding(false)}}>取消</button>
      </div> : <button type="button" className="vt-draft-add-button" onClick={()=>setAdding(true)}>{header?'＋ 指令头字段':'＋ 添加参数'}</button>)}
    >
      {(field,_,highlight)=>{
        const key=String(field.name);
        return <div className="vt-draft-pair" key={key}>
          {header?<input className="vt-header-key" aria-label={'参数名 '+key} defaultValue={key} title={key}
            onBlur={e=>{
              const name=e.target.value.trim();
              if(!name||Object.hasOwn(values,name)){e.target.value=key;return}
              change(Object.fromEntries(Object.entries(values).map(([k,v])=>[k===key?name:k,v])));
            }}/>:<span title={key}>{highlight(key)}</span>}
          <DraftValue label={'本步取值 '+key} value={values[key]} change={v=>change({...values,[key]:v})}/>
          <button type="button" aria-label={'移除字段 '+key} title="移除字段" onClick={()=>{const next={...values};delete next[key];change(next)}}>×</button>
        </div>;
      }}
    </ParameterPages>
  </section>;
}

export function RowActions<T>({rows,index,change,remove}:{
  rows:T[];index:number;change(rows:T[]):void;remove?():void;
}) {
  const move=(delta:number)=>{
    const next=rows.slice();
    next.splice(index+delta,0,...next.splice(index,1));change(next);
  };
  return <div className="vt-draft-actions">
    <button type="button" disabled={!index} title="上移" aria-label={'上移第 '+(index+1)+' 项'} onClick={()=>move(-1)}>↑</button>
    <button type="button" disabled={index===rows.length-1} title="下移" aria-label={'下移第 '+(index+1)+' 项'} onClick={()=>move(1)}>↓</button>
    <button type="button" aria-label={'移除第 '+(index+1)+' 项'} onClick={remove??(()=>change(rows.filter((_,i)=>i!==index)))}>移除</button>
  </div>;
}

export type FirmwareProps = { binding?:React.ReactNode; read?:TcRead; firmware?:ResourceChoice[] };
export function FirmwareField({id,choices,change}:{id:string;choices?:ResourceChoice[];change(id:string):void}) {
  return choices?.length ?
    <select className="vt-draft-firmware" aria-label="固件" value={id} title={choices.find(o=>o.id===id)?.label||id} onChange={e=>change(e.target.value)}>
      <option value="">选择 ELF / OUT</option>
      {id&&!choices.some(o=>o.id===id)&&<option value={id}>{id}（未登记）</option>}
      {choices.map(o=><option key={o.id} value={o.id}>{o.label}</option>)}
    </select> : <input className="vt-draft-firmware" aria-label="固件标识" placeholder="固件资源 ID" value={id} title={id} onChange={e=>change(e.target.value)}/>;
}

export function SymbolPicker({read,firmwareId,version,issue,add,prefix,actions,available,keepResults}:{
  prefix?:React.ReactNode;actions?:React.ReactNode;available?:number;keepResults?:boolean;
  read:TcRead; firmwareId:string; version?:string; issue(row:Json):string; add(rows:Json[],version:string):void;
}) {
  const [query,setQuery]=useState('');
  const [pending,setPending]=useState(false);
  const [error,setError]=useState('');
  const [page,setPage]=useState<{rows:Json[];next?:number;version:string;total:number}>();
  const [selected,setSelected]=useState<number[]>([]);
  const request=useRef<AbortController>();
  useEffect(()=>()=>request.current?.abort(),[]);
  async function search(offset=0){
    request.current?.abort();
    const current=request.current=new AbortController();
    setPending(true);setError('');
    if(!offset){setSelected([]);setPage(undefined)}
    try {
      const result=await read('tc.symbol.search',{firmwareResourceId:firmwareId,query:query.trim(),offset,limit:100,
        firmwareVersion:offset?page?.version:version},current.signal);
      if(current.signal.aborted)return;
      if(result.firmwareResourceId!==firmwareId||!Array.isArray(result.symbols))throw Error('固件或符号表已变化，请重新检索。');
      setPage({rows:[...(offset?page?.rows??[]:[]),...result.symbols],next:result.nextOffset as number|undefined,
        version:String(result.firmwareVersion),total:Number(result.total)});
    } catch(e){if(!current.signal.aborted)setError((e as Error).message)}
    finally{if(!current.signal.aborted)setPending(false)}
  }
  const append=(rows:Json[])=>{
    if(available!=null && rows.length>available){setError('最多还能加入 '+available+' 项。');return}
    if(!page)return;
    add(rows,page.version);
    setSelected([]);setError('');
    if(!keepResults){setPage(undefined);setQuery('')}
  };
  return <div className="vt-draft-symbols">
    <div className="vt-draft-tools">
      {prefix}
      <input type="search" aria-label="搜索固件变量" value={query} disabled={!firmwareId}
        placeholder={firmwareId?'搜索变量名':'请先选固件'}
        onChange={e=>{request.current?.abort();setPending(false);setPage(undefined);setSelected([]);setError('');setQuery(e.target.value)}}
        onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();void search()}}}/>
      <button type="button" disabled={!firmwareId||pending} aria-label="检索符号" title="检索符号（Enter）"
        onClick={()=>void search()}>{pending?'检索中…':'检索'}</button>
      {actions}
    </div>
    {page&&<div className="vt-draft-tools"><small>{page.rows.length} / {page.total} 项</small>
        {page.next!=null&&<button type="button" disabled={pending} onClick={()=>void search(page.next)}>加载更多</button>}
        <button type="button" disabled={!selected.length||pending} onClick={()=>append(page.rows.filter((_,i)=>selected.includes(i)))}>加入所选（{selected.length}）</button>
        <button type="button" onClick={()=>{request.current?.abort();setPending(false);setPage(undefined)}}>收起结果</button></div>}
    {error&&<p role="alert">{error}</p>}
    {page&&(!page.rows.length?<p>未找到匹配变量。</p>:<div className="vt-draft-scroll"><table>
      <thead><tr><th>选择</th><th>固件变量</th><th>地址</th><th>类型</th><th>字节</th><th>操作</th></tr></thead>
      <tbody>{page.rows.map((row,i)=>{
        const name=String(row.qualified_name??row.name),problem=issue(row);
        return <tr key={i} onDoubleClick={()=>{if(!problem&&!pending)append([row])}}>
          <td><input type="checkbox" aria-label={'选择 '+name} disabled={!!problem} checked={selected.includes(i)}
            onChange={e=>setSelected(e.target.checked?[...selected,i]:selected.filter(n=>n!==i))}/></td>
          <td>{name}</td><td>{String(row.address??'—')}</td><td>{String(row.type_name??row.type??'—')}</td><td>{String(row.size??'—')}</td>
          <td>{problem||<button type="button" disabled={pending} onClick={()=>append([row])}>加入</button>}</td>
        </tr>;
      })}</tbody>
    </table></div>)}
  </div>;
}

const scalarTypes=['uint8','uint16','uint32','uint64','int8','int16','int32','int64','float32','float64'];
function WriteValue({row,index,change}:{row:Json;index:number;change(row:Json):void}){
  const [draft,setDraft]=useState<string>();
  const current=Array.isArray(row.values)?row.values.join(', '):String(row.value??'');
  return <input aria-label={'写入值 '+(index+1)} value={draft??current} placeholder="数值或逗号分隔的数组" title={current}
    onBlur={()=>setDraft(undefined)} onChange={e=>{
      const text=e.target.value;
      setDraft(text);
      const {value,values,elementCount,...rest}=row;
      const converted:Json=toMemoryOperations('write',[{symbol:{},length:'',value:text}])[0];
      change({...rest,...(converted.values?{values:converted.values,elementCount:converted.elementCount}:{value:converted.value})});
    }}/>;
}

export function MemoryWrites({payload,patch,read,header,binding}:FirmwareProps & {
  payload:Payload;patch(delta:Partial<Payload>):void;header:React.ReactNode;
}) {
  const [showHeader,setShowHeader]=useState(false);
  const addressMode=Array.isArray(payload.addresses);
  const rows=addressMode?payload.addresses as Json[]:payload.memory_writes??[];
  const id=payload.firmware_resource_id??'';
  const change=(next:Json[])=>patch(addressMode?{addresses:next}:{memory_writes:next,...(!next.length?{firmware_version:undefined}:{})});
  const title=binding ?? <strong>内存修改（{rows.length}）</strong>;
  const showMetadata=!addressMode && rows.some(row=>row.address || row.type || row.dataType || row.size || row.length);
  const actions=<>
    {!rows.length && <button type="button" onClick={()=>patch(addressMode?{addresses:undefined,byte_order:undefined}:{addresses:[],memory_writes:undefined})}>
      {addressMode?'按变量写入':'按地址写入'}</button>}
    <button type="button" aria-expanded={showHeader} onClick={()=>setShowHeader(!showHeader)}>包头设置</button>
    <button type="button" onClick={()=>change([...rows,addressMode?{address:'',dataType:'uint32',value:''}:{qualifiedName:'',value:''}])}>＋ 写入项</button>
  </>;
  const symbolEditor=read&&!addressMode;
  return <section className="vt-draft-section vt-command-strip" aria-label="内存修改">
    {symbolEditor?<SymbolPicker key={id} prefix={title} actions={actions} read={read} firmwareId={id}
      version={payload.firmware_version as string|undefined}
      issue={s=>!s.writable?'不可写':rows.some(r=>r.symbolId!=null && r.symbolId===(s.id??s.symbol_id))?'已加入':''}
      add={(symbols,version)=>patch({firmware_version:version,memory_writes:[...rows,...symbols.map(s=>({
        qualifiedName:s.qualified_name??s.name,symbolId:s.id??s.symbol_id,address:s.address,size:s.size,type:s.type_name??s.type,value:''
      }))]})}/>:
      <div className="vt-draft-tools">{title}
        {addressMode && <select aria-label="写入字节序" value={String(payload.byte_order??'little')} onChange={e=>patch({byte_order:e.target.value})}>
          <option value="little">小端</option><option value="big">大端</option></select>}
        {actions}
      </div>}
    {showHeader&&<div className="vt-draft-header-fields">{header}</div>}
    {!rows.length?<p className="vt-draft-empty">{addressMode?'请输入 0x 地址、数据类型和写入值。':'添加写入项，填写固件变量的完整名称和写入值。'}</p>:
    <div className="vt-draft-scroll"><table aria-label="内存修改列表" className="vt-write-table">
      <thead><tr><th>序号</th><th>{addressMode?'地址 / 数据类型':'变量名'}</th>
        {showMetadata&&<><th className="vt-symbol-address">地址 HEX</th><th className="vt-symbol-type">类型</th>
          <th className="vt-symbol-size">字节</th></>}
        <th>写入值</th><th>操作</th></tr></thead>
      <tbody>{rows.map((row,i)=>{
        const update=(next:Json)=>change(rows.map((item,n)=>n===i?next:item));
        const block=row.manualBlock as Json|undefined;
        const addr=block??row;
        const patchAddress=(v:Json)=>update(block?{manualBlock:{...block,...v}}:{...row,...v});
        const size=String(row.size??row.length??'');
        const address=String(row.address??'—');
        const type=String(row.type??row.dataType??'—');
        const info=[address,type,size].join(' · ');
        const name=String(row.qualifiedName??'');
        return <tr key={i}><td>{i+1}</td><td>
          {addressMode||block?<div className="vt-address-input">
            <input aria-label={'地址 '+(i+1)} value={String(addr.address??'')} placeholder="0x00000000" onChange={e=>patchAddress({address:e.target.value})}/>
            {block?<span>{String(block.dataType)} · {block.byteOrder==='big'?'BE':'LE'}</span>:
              <select aria-label={'数据类型 '+(i+1)} value={String(row.dataType??'uint32')} onChange={e=>update({...row,dataType:e.target.value})}>
                {Array.from(new Set([...scalarTypes,String(row.dataType??'uint32')])).map(type=><option key={type}>{type}</option>)}</select>}
          </div>:
            <input aria-label={'变量名 '+(i+1)} value={name} title={showMetadata?name+' · '+info:name} spellCheck={false}
              placeholder={row.symbolId!=null?'符号 ID '+row.symbolId:'完整变量名，例如 g_gnc.engine_enable'}
              onChange={e=>{const {symbolId,address,type,size,length,dataType,...rest}=row;update({...rest,qualifiedName:e.target.value})}}/>}
          </td>
          {showMetadata&&<>
            <td className="vt-symbol-address" title={address}><code>{address}</code></td>
            <td className="vt-symbol-type" title={type}>{type}</td>
            <td className="vt-symbol-size">{size.replace(/\s*B$/i,'')||'—'}</td>
          </>}
          <td>{addressMode||block?<DraftValue label={'写入值 '+(i+1)} value={addr.value} change={value=>patchAddress({value})}/>:
            <WriteValue row={row} index={i} change={update}/>}</td>
          <td><RowActions rows={rows} index={i} change={change}/></td></tr>;
      })}</tbody>
    </table></div>}
  </section>;
}
