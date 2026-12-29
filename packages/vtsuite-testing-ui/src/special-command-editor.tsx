import React, { useCallback, useState } from 'react';
import { appendParameters, selectParameters, type ParameterSelection } from '../../vtsuite-telecommand-ui/src/parameter-table-selection.js';
import { useTable } from '../../vtsuite-telecommand-ui/src/special-tables.js';
import { decodeReplacement } from '../../vtsuite-telecommand-ui/src/special-decode.js';
import { compileInjection, type ParameterDefinition, type TableInfo } from '../../vtsuite-telecommand-ui/src/parameter-table.js';
import { compileReplacement, type ReplacementRow } from '../../vtsuite-telecommand-ui/src/telemetry-replacement.js';
import { removeReplacementRow, replacementSymbol } from '../../vtsuite-telecommand-ui/src/telemetry-replacement-symbols.js';
import { emptySpecial, specialKey, specialMatches, validSpecial, type SpecialCommand, type SpecialKind } from './special-commands.js';
import { FirmwareField, RowActions, SymbolPicker, type FirmwareProps } from './draft-command-fields.js';
import type { Json } from './model.js';

type Props = FirmwareProps & { change(data: SpecialCommand): void; tools?:React.ReactNode; header?:React.ReactNode };
type Injection = Extract<SpecialCommand, {kind:'parameter_injection'}>;
type Replacement = Extract<SpecialCommand, {kind:'telemetry_replacement'}>;

function ParameterCatalog({read,data,change,tools,header,binding}:Props & {data:Injection}) {
  const search = useCallback(async (query:string,offset:number,signal:AbortSignal)=>{
    const result=await read!('parameter_table',{query,offset},signal);
    return {info:result.info as TableInfo|null,rows:result.rows as ParameterDefinition[],total:Number(result.total)};
  },[read]);
  const [refresh,setRefresh]=useState(0);
  const table=useTable({search},refresh);
  const reload=()=>setRefresh(n=>n+1);
  React.useEffect(()=>{
    window.addEventListener('vtsuite:parameter-table-replaced',reload);
    return ()=>window.removeEventListener('vtsuite:parameter-table-replaced',reload);
  },[]);
  const [picked,setPicked]=useState<ParameterSelection>(new Map());
  const anchor=React.useRef<number>();
  const different=!!data.items.length && !!table.info && data.revision!==table.info.revision;
  const selected=new Set(data.items.map(i=>i.field.row));
  const available=table.rows.filter(f=>!selected.has(f.row));
  const add=(rows:ParameterSelection)=>{
    if(!table.info||different||table.pending)return;
    change({...data,items:appendParameters(data.items,rows),revision:table.info.revision});
    setPicked(new Map());anchor.current=undefined;
  };
  React.useEffect(()=>{setPicked(new Map());anchor.current=undefined},[table.info?.revision,table.query,table.offset]);
  return <>
    <div className="vt-draft-tools">{binding}
      <input type="search" aria-label="搜索参数总表" title={table.info?.filename||'参数总表'} placeholder="搜索参数总表" value={table.query} onChange={e=>table.search(e.target.value)}/>
      <button type="button" disabled={table.pending} onClick={reload}>刷新</button>
      <button type="button" disabled={!picked.size||different||table.pending} onClick={()=>add(picked)}>加入所选{picked.size>0?'（'+picked.size+'）':''}</button>
      {tools}
    </div>
    {header}
    {different&&<p role="status">已保留原总表版本的注入项。清空后可从当前总表重新选择。</p>}
    {table.error?<p role="alert">{table.error}</p>:!table.info?<p className="vt-draft-empty">{table.pending?'正在读取参数总表…':'请先在指令生成页加载参数总表。'}</p>:
      <div className="vt-draft-scroll vt-parameter-catalog" key={table.offset}><table aria-label="参数总表">
        <thead><tr><th>选择</th><th>编码</th><th>参数名称</th><th>变量符号</th><th>类型</th><th>操作</th></tr></thead>
        <tbody>{table.rows.map(f=>{
          const present=selected.has(f.row),disabled=present||different||table.pending;
          const choose=(shift:boolean,toggle:boolean)=>{
            if(disabled)return;
            setPicked(selectParameters(picked,available,f.row,anchor.current,shift,toggle));
            if(!shift)anchor.current=f.row;
          };
          const one=()=>add(new Map([[f.row,f]]));
          return <tr key={f.row} title={[f.group,f.description].filter(Boolean).join(' · ')}
            aria-selected={picked.has(f.row)} onClick={e=>choose(e.shiftKey,e.ctrlKey||e.metaKey)}
            onDoubleClick={()=>{if(!disabled)one()}}>
            <td><input type="checkbox" aria-label={'选择 '+f.name} checked={picked.has(f.row)} disabled={disabled}
              onClick={e=>e.stopPropagation()} onChange={()=>choose(false,true)}/></td>
            <td><code>{f.code}</code></td><td>{f.name}</td><td>{f.symbol||f.variable}</td><td>{f.type}{f.little?' LE':' BE'}</td>
            <td><button type="button" disabled={disabled} onClick={e=>{e.stopPropagation();one()}}>{present?'已选':'加入'}</button></td>
          </tr>;
        })}</tbody>
      </table>{!table.rows.length&&<p>未找到匹配的参数</p>}</div>}
    {(data.items.length>0||table.total>60)&&<div className="vt-draft-tools vt-injection-summary">
      <strong>本次注入 <small>{data.items.length} 项</small></strong>
      {table.total>60&&<div role="group" aria-label="参数总表翻页">
        <button type="button" disabled={table.pending||!table.offset} onClick={()=>table.setOffset(table.offset-60)}>上一页</button>
        <small aria-live="polite">{table.pending?'加载中…':`${table.offset+1}–${table.offset+table.rows.length} / ${table.total}`}</small>
        <button type="button" disabled={table.pending||table.offset+60>=table.total} onClick={()=>table.setOffset(table.offset+60)}>下一页</button>
      </div>}
    </div>}
  </>;
}

const types=['uint8','uint16','uint32','uint64','int8','int16','int32','int64','float32','float64','raw'];
function InjectionEditor({data,read,change,tools,header,binding}:Props & {data:Injection}) {
  const {items}=data;
  const compiled=compileInjection(items);
  const [open,setOpen]=useState(!items.length);
  const set=(next:Injection['items'])=>change({...data,items:next});
  const add=()=>{
    const field:ParameterDefinition={row:Math.max(0,...items.map(i=>i.field.row))+1,code:'',name:'',type:'uint32',little:false,
      symbol:'',variable:'',group:'',description:'',unit:'',initial:'',options:[]};
    set([...items,{field,value:''}]);
  };
  const actions=<>{tools}
    {read?<button type="button" aria-expanded={open} onClick={()=>setOpen(!open)}>{open?'收起总表':'从参数总表选择'}</button>:
      <button type="button" onClick={add}>＋ 注入项</button>}
    {!!items.length&&<button type="button" title={'清空本次注入的 '+items.length+' 项'} onClick={()=>{set([]);setOpen(true)}}>清空</button>}
  </>;
  return <section className="vt-draft-section vt-command-strip" aria-label="参数注入">
    {read&&open?<ParameterCatalog binding={binding} data={data} read={read} change={change} tools={actions} header={header}/>:<>
      <div className="vt-draft-tools">{binding}{actions}</div>{header}
    </>}
    {!!items.length&&<div className="vt-draft-scroll"><table className="vt-inject-table" aria-label="本次注入项">
      <thead><tr><th>编码</th><th>参数名称</th><th>类型 / 字节序</th><th>本次值</th><th className="vt-draft-hex">编码及数值 HEX</th><th>操作</th></tr></thead>
      <tbody>{items.map(({field,value},i)=>{
        const patch=(delta:Partial<ParameterDefinition>,next=value)=>set(items.map((item,n)=>n===i?{...item,field:{...item.field,...delta},value:next}:item));
        const part=compiled.parts[i], label=field.name||'第 '+(i+1)+' 项';
        return <tr key={i}>
          <td>{read?<code>{field.code}</code>:<input aria-label={'参数编码 '+(i+1)} placeholder="4 位 HEX" value={field.code} onChange={e=>patch({code:e.target.value.trim().toUpperCase()})}/>}</td>
          <td title={[field.name,field.symbol,field.variable,field.description].filter(Boolean).join(' · ')}>{read?field.name:<input aria-label={'参数名称 '+(i+1)} value={field.name} onChange={e=>patch({name:e.target.value})}/>}
          </td>
          <td>{read?field.type+' · '+(field.little?'LE':'BE'):<div className="vt-draft-encoding">
            <select aria-label={'参数类型 '+(i+1)} value={field.type} onChange={e=>patch({type:e.target.value})}>
              {Array.from(new Set([...types,field.type])).map(t=><option key={t}>{t}</option>)}</select>
            <select aria-label={'字节序 '+(i+1)} value={field.little?'LE':'BE'} onChange={e=>patch({little:e.target.value==='LE'})}><option>BE</option><option>LE</option></select></div>}</td>
          <td><div className="vt-draft-value">{field.options.length?<select aria-label={label+' 本次值'} value={value} onChange={e=>patch({},e.target.value)}>
            <option value="">请选择</option>{field.options.map((o,n)=><option key={n} value={o.value}>{o.label}（{o.value}）</option>)}</select>:
            <input aria-label={label+' 本次值'} value={value} onChange={e=>patch({},e.target.value)}/>}{field.unit&&<span>{field.unit}</span>}</div></td>
          <td className="vt-draft-hex" title={part.error||part.hex}>{part.error?<span role="alert">{part.error}</span>:<code>{part.hex}</code>}</td>
          <td><RowActions rows={items} index={i} change={set}/></td>
        </tr>;
      })}</tbody></table></div>}
    {compiled.parts.some(p=>p.error)&&<p className="vt-draft-validation" role="alert">{compiled.parts.find(p=>p.error)?.error}</p>}
    {!items.length&&!read&&<p className="vt-draft-empty">添加注入项，按参数总表填写编码、类型、字节序和本次值。</p>}
  </section>;
}

function ReplacementEditor({data,firmware,read,change,tools,header,binding}:Props & {data:Replacement}) {
  const [id,setId]=useState('');
  const {rows}=data;
  const compiled=compileReplacement(rows);
  const set=(value:ReplacementRow[])=>change({...data,rows:value});
  const actions=<>{tools}
    <button type="button" title={'替换项 '+rows.length+' / 255'} disabled={rows.length>=255} onClick={()=>set([...rows,{address:'',length:'6',offset:''}])}>＋ 替换项</button>
    {!!rows.length&&<button type="button" onClick={()=>set([])}>清空</button>}
  </>;
  return <section className="vt-draft-section vt-command-strip" aria-label="遥测替换">
    {read?<SymbolPicker keepResults key={id} firmwareId={id} read={read} issue={symbol=>replacementSymbol(symbol).issue}
      available={255-rows.length} actions={actions} prefix={<>{binding}<FirmwareField id={id} choices={firmware} change={setId}/></>}
      add={symbols=>set([...rows,...symbols.map(s=>replacementSymbol(s).row)])}/>:
      <div className="vt-draft-tools">{binding}{actions}</div>}
    {header}
    {!rows.length?<p className="vt-draft-empty">添加替换项并填写首条包 4 偏移。后续偏移留空时自动接续。</p>:
      <div className="vt-draft-scroll"><table aria-label="替换项" className="vt-replace-table">
        <thead><tr><th>序号</th><th>地址 HEX</th><th className="vt-optional-symbol">固件变量</th><th>长度（字节）</th><th>包 4 偏移</th><th className="vt-draft-hex">条目 HEX</th><th>操作</th></tr></thead>
        <tbody>{rows.map((row,i)=>{
          const patch=(delta:Partial<ReplacementRow>)=>set(rows.map((item,n)=>n===i?{...item,...delta}:item));
          const part=compiled.parts[i],label='第 '+(i+1)+' 条';
          return <tr key={i} title={part.error||part.hex}><td>{i+1}</td>
            <td><input aria-label={label+'地址'} placeholder="0x00000000" value={row.address}
              onChange={e=>patch({address:e.target.value,variable:undefined,dataType:undefined})}/></td>
            <td className="vt-optional-symbol" title={[row.variable,row.dataType].filter(Boolean).join(' · ')}>{row.variable||'手工'}</td>
            <td><input aria-label={label+'长度'} value={row.length} onChange={e=>patch({length:e.target.value})}/></td>
            <td><input aria-label={label+'包 4 偏移'} value={row.offset} placeholder={part.automatic?part.offset==null?'无法接续':'自动 '+part.offset:'手动填写'}
              onChange={e=>patch({offset:e.target.value})}/></td>
            <td className="vt-draft-hex" title={part.error||part.hex}>{part.error?<span role="alert">{part.error}</span>:<code>{part.hex}</code>}</td>
            <td><RowActions rows={rows} index={i} change={set} remove={()=>set(removeReplacementRow(rows,i))}/></td>
          </tr>;
        })}</tbody>
      </table></div>}
    {compiled.error && rows.length>0 && <p className="vt-draft-validation" role="alert">{compiled.error}</p>}
  </section>;
}

export function SpecialEditor({ read, firmware, kind, data, parameters, change, header, binding }: Props & {
  kind: SpecialKind; data?: SpecialCommand; parameters: Json;
}) {
  const [showHeader,setShowHeader]=useState(false);
  const raw = parameters[specialKey(kind)];
  let selected = data ?? emptySpecial(kind);
  if (!data && typeof raw === 'string' && kind === 'telemetry_replacement') {
    const rows = decodeReplacement(raw);
    if (rows) selected = { kind, rows };
  }
  if (!validSpecial(selected) || selected.kind !== kind || !specialMatches(selected, parameters)) {
    return <><div className="vt-draft-tools">{binding}</div><div className="vt-test-inline-alert" role="alert">
      无法还原专用条目，保留已存码字。<code>{String(raw ?? '')}</code>
      <button type="button" onClick={() => change(emptySpecial(kind))}>清空并重新编制</button>
    </div></>;
  }
  const options={read,change,firmware,binding,
    tools:header?<button type="button" aria-expanded={showHeader} onClick={()=>setShowHeader(!showHeader)}>包头设置</button>:null,
    header:header&&showHeader?<div className="vt-draft-header-fields">{header}</div>:null};
  return selected.kind === 'parameter_injection' ? <InjectionEditor data={selected} {...options}/> :
    <ReplacementEditor data={selected} {...options}/>;
}
