import { calculationMethods } from '../../vtsuite-core/src/report/criterion-curves.js';
import { counterChoices, counterSummary } from './counter.js';
export type Json = Record<string, any>;
export const copy = <T,>(v: T): T => structuredClone(v);
export const uid = (kind: string) => kind + '-' + crypto.randomUUID();
export const modes = [['CHECK_ONCE','单次判读'],['REACH','区间内达标'],['HOLD','持续监视'],['RECORD_CHANGES','仅记录变化'],['PLOT_ONLY','仅绘图']];
export const operations = [['equal','='],['not_equal','≠'],['greater','>'],['greater_equal','≥'],['less','<'],['less_equal','≤'],['between','范围内'],['outside','范围外'],...counterChoices,['counter_delta','相邻计数变化']];
export const methods = [['SINGLE','单个遥测'], ...calculationMethods];
export function newCriterion(d?: Json): Json { return { criterion_id:uid('criterion'),telemetry_id:d?.id ?? '',telemetry_name:d?.name ?? '',telemetry_type:d?.dataType ?? '',op:'greater_equal',target_configured:false,value_source:'ENGINEERING',content_type:'STANDARD',tolerance_mode:'none' }; }
export function newRule(d?:Json):Json {return {rule_id:uid('rule'),name:d?.name || '新监视规则',description:'',enabled:true,severity:'WARNING',alarm_action:'ALARM',alarm_direction:'WHEN_FALSE',judgement_interval:{requirement:'CHECK_ONCE',start:{type:'IMMEDIATE',entry_window_ms:500,logic:'AND',criteria:[]},end:{type:'SESSION_END',duration_ms:50000,logic:'AND',criteria:[]}},assertion:{logic:'AND',criteria:d?[newCriterion(d)]:[]},timing:{start_delay_ms:0,continuous_satisfaction_ms:0,abnormal_confirm_ms:0,recovery_confirm_ms:0}};}
export function newProfile():Json {return {document_type:'vtm.monitoring-profile',schema_version:'1.0',profile_id:uid('profile'),name:'新监视准则',description:'',version:'1.0',groups:[{group_id:uid('group'),name:'常规监视',rules:[]}],update_reminder:{enabled:false,threshold_seconds:10}};}
export const ungroupedId = '__vtm_internal_ungrouped__';
export function ungrouped(profile: Json): Json {
  const existing=profile.groups.find((g:Json)=>g.group_id===ungroupedId);
  if(existing)return existing;
  const group={group_id:ungroupedId,name:'未分组',rules:[]};
  profile.groups.push(group);
  return group;
}

// Move the original rule objects in tree order. Rules already in the target keep their positions.
export function moveRules(profile: Json, ids: string[], destination: string) {
  const selected=new Set(ids);
  const moved:Json[]=profile.groups.flatMap((g:Json)=>g.group_id===destination?[]:g.rules.filter((r:Json)=>selected.has(r.rule_id)));
  if(!moved.length)return;
  const target=destination===ungroupedId?ungrouped(profile):profile.groups.find((g:Json)=>g.group_id===destination);
  if (!target)return;
  for(const g of profile.groups)if(g!==target)g.rules=g.rules.filter((r:Json)=>!selected.has(r.rule_id));
  target.rules.push(...moved);
}
export function independent(value:Json):Json {const v=copy(value);if(v.profile_id)v.profile_id=uid('profile');if(v.group_id&&v.group_id!==ungroupedId)v.group_id=uid('group');if(v.rule_id)v.rule_id=uid('rule');if(v.criterion_id)v.criterion_id=uid('criterion');if(v.groups)v.groups=v.groups.map(independent);if(v.rules)v.rules=v.rules.map(independent);if(v.assertion)v.assertion.criteria=v.assertion.criteria.map(independent);if(v.judgement_interval)for(const end of ['start','end'])v.judgement_interval[end].criteria=v.judgement_interval[end].criteria.map(independent);return v;}
export function comparisonParts(c:Json) {
  const target=c.target_configured===false?'待设置':c.value_source==='RAW'?c.raw_target??`${c.raw_lower} ～ ${c.raw_upper}`:c.op==='between'||c.op==='outside'?`${c.lower} ～ ${c.upper}`:c.value??c.values?.join('、')??'';
  const operator=operations.find(op=>op[0]===c.op)?.[1]??({approximately_equal:'≈',approximately_not_equal:'≉',enum_equal:'=',enum_in:'属于'} as Json)[c.op]??c.op;
  const label=c.op==='enum_equal' && c.target_configured!==false && c.enum_label?' · '+c.enum_label:'';
  const percentage=Number(((c.relative_tolerance??0)*100).toPrecision(12))+'%';
 const tolerance=c.tolerance_mode==='percentage'?' ± '+percentage:c.tolerance_mode==='absolute'?' ± '+(c.absolute_tolerance??0):
   c.tolerance_mode==='absolute_and_percentage'?' ± '+(c.absolute_tolerance??0)+' / '+percentage:'';
  return {operator, threshold:String(target)+label+tolerance};
}
export function criteriaSummary(c:Json):string {
  const subject = c.calculation ? methods.find(m=>m[0]===c.calculation.method)?.[1]+'('+c.calculation.telemetry_ids.join(', ')+')' : c.telemetry_name||c.telemetry_id;
  if (c.content_type==='PLOT_ONLY') return subject;
  if (c.content_type==='CHANGE_EVENT') return subject+' 变化事件';
  if (c.op==='counter_increment') return subject+' '+counterSummary(c.increment_mode,c.target_configured===false?'待设置':c.increment??c.counter_increment??c.value??1);
  if (c.op==='counter_delta') return subject+' 相邻计数变化 '+operations.find(op=>op[0]===(c.delta_operator??'less_equal'))?.[1]+' '+c.value;
  const {operator,threshold}=comparisonParts(c);
  return [subject,operator,threshold].join(' ');
}
export function intervalSummary(r:Json):string {const i=r.judgement_interval;return `${i.start.type==='IMMEDIATE'?'立即开始':'条件满足'} → ${{SESSION_END:'本次监视结束',START_FALSE:'开始条件不再满足',CONDITION:'结束条件满足',DURATION:`${i.end.duration_ms/1000} s`}[i.end.type as string]??i.end.type}`;}
// The picker returns the complete basket. Keep its order and existing bindings.
export function plotVariables(definitions: Json[], previous: Json[] = []): Json[] {
 const byId = new Map(previous.map(item => [item.telemetry_id, item]));
 const result = new Map<string, Json>();
 for (const d of definitions) {
  const id = String(d.id ?? d.telemetryId ?? d.identity?.telemetryId ?? '').trim();
  if (!id || /Array|String|Bytes/i.test(d.dataType ?? '') || d.elementCount > 1)
   throw new Error('仅绘图需要数值或状态遥测，请检查“' + (d.name || id || '未命名变量') + '”。');
  if (result.has(id)) continue;
  const old = byId.get(id);
  result.set(id, {
   ...(d.snapshot ? {telemetry_definition_snapshot: d.snapshot} : {}),
   ...old, criterion_id: old?.criterion_id || uid('criterion'), content_type: 'PLOT_ONLY',
   telemetry_id: id, telemetry_name: d.name || old?.telemetry_name || id,
   telemetry_type: d.dataType || old?.telemetry_type || '', value_source: 'ENGINEERING',
  });
 }
 return [...result.values()];
}

export function plotReport(value: Json = {}, criteria: Json[]): Json {
 const ids = new Set(criteria.map(c => c.telemetry_id));
 const steps = Array.isArray(value.stepIds) ? value.stepIds.filter(id => ids.has(id)) : [];
 return { ...value, include: true, plot: 'always', plotLayout: value.plotLayout === 'overlay' ? 'overlay' : 'separate',
  stepIds: [...new Set(steps)] };
}

function directVariables(criteria: Json[]): Json[] {
 return criteria.flatMap(c => c.calculation?.telemetry_ids?.map((id:string) => ({id})) ??
  (c.telemetry_id ? [{id:c.telemetry_id, name:c.telemetry_name, dataType:c.telemetry_type, snapshot:c.telemetry_definition_snapshot}] : []));
}

const draftKey = (mode: string) => mode === 'RECORD_CHANGES' ? '_changes' : mode === 'PLOT_ONLY' ? '_plots' : '_comparison';
export function changeMode(rule: Json, mode: string): Json {
 const r = copy(rule), before = r.judgement_interval.requirement;
 r.judgement_interval.requirement = mode;
 if (draftKey(before) === draftKey(mode)) return r;
 const current = r.assertion.criteria;
 r[draftKey(before)] = current;
 if (mode === 'PLOT_ONLY') {
  r._previousOptions = {report:r.report, repeat_policy:r.repeat_policy, usage:r.usage, timing:r.timing};
  r.repeat_policy = r.usage = undefined;
  r.timing = { start_delay_ms:r.timing?.start_delay_ms ?? 0 };
  r.assertion.criteria = r._plots ?? plotVariables(directVariables(current));
  r.report = plotReport(r._plotReport ?? {title:r.report?.title}, r.assertion.criteria);
 } else {
  if (before === 'PLOT_ONLY') {
   r._plotReport = r.report;
   Object.assign(r,r._previousOptions ?? {report:undefined});
  }
  r.assertion.criteria = r[draftKey(mode)] ?? directVariables(current).map(d => newCriterion(d));
 }
 return r;
}

export function clearModeDrafts(rule: Json) {
 for (const key of ['_changes','_comparison','_plots','_plotReport','_previousOptions']) delete rule[key];
}

function validatePlot(rule: Json) {
 const criteria: Json[] = rule.assertion?.criteria ?? [];
 const ids = new Set<string>(), keys = new Set<string>();
 const label = '规则“' + (rule.name || '未命名规则') + '”';
 if (!criteria.length) throw new Error(label + '请至少选择一项绘图变量。');
 for (const item of criteria) {
  if (typeof item.criterion_id !== 'string' || !item.criterion_id.trim() || keys.has(item.criterion_id)
   || typeof item.telemetry_id !== 'string' || !item.telemetry_id.trim() || item.content_type !== 'PLOT_ONLY'
   || item.value_source !== 'ENGINEERING' || item.calculation || item.op || item.target_configured
   || item.minimum_delta !== undefined || item.minimum_event_interval_ms !== undefined
   || /Array|String|Bytes/i.test(item.telemetry_type ?? ''))
   throw new Error(label + '请重新选择有效的绘图变量。');
  if (ids.has(item.telemetry_id)) throw new Error(label + '绘图变量不能重复。');
  ids.add(item.telemetry_id);
  keys.add(item.criterion_id);
 }
 rule.report = plotReport(rule.report, criteria);
}

// Keep typing state in the editor. Drafts only receive a normalized copy or a validation error.
export function inlineCriterion(row:Json, record:boolean, definitions?:Json[]):Json {
 if(!row._editingCondition) return row;
 const {_editingCondition,...input}=row;
 try {
  if(!record&&input.content_type!=='CHANGE_EVENT'&&input.value_source==='RAW'&&input.op!=='counter_increment'){
   const keys=['between','outside'].includes(input.op)?['lower','upper']:['value'];
   if(keys.some(k=>input['_input_'+k]!==undefined&&!/^0x[0-9a-f]+$/i.test(String(input['_input_'+k]).trim())))
     throw new Error('原码目标须为完整的 0x 十六进制。');
  }
  return normalizeCriterion(input,record,definitions?.find(d=>d.id===row.telemetry_id),definitions);
 } catch(error) {
  return {...input,_editingCondition:error instanceof Error?error.message:String(error)};
 }
}

export function normalizeCriterion(input:Json,record=false,definition?:Json,definitions?:Json[]):Json {
 const value=copy(input),method=value.calculation?.method;
 if(!method&&definition){value.telemetry_name=definition.name??'';value.telemetry_type=definition.dataType??'';}
 const ids=method?value.calculation.telemetry_ids:value.telemetry_id?[value.telemetry_id]:[];
 if(!ids.length||new Set(ids).size!==ids.length)throw new Error('请选择有效且不重复的遥测变量。');
 if(method==='DIFFERENCE'&&ids.length!==2||method==='ABS'&&ids.length!==1||method==='SPREAD'&&ids.length<2)throw new Error('所选遥测数量不符合计算方式要求。');
 if(!method&&/Array|String|Bytes/.test(definition?.dataType??''))throw new Error('请选择受支持的数值或状态遥测变量。');
 if(definitions){for(const id of ids){const d=definitions.find(v=>v.id===id);if(!d||/Array|String|Bytes/.test(d.dataType??''))throw new Error('当前协议中没有可用于判读的遥测：'+id);}}
 for(const [key,limit] of [['minimum_delta',1e20],['minimum_event_interval_ms',86400000],['absolute_tolerance',1e20],['relative_tolerance',1e20]] as const)if(value[key]!==undefined&&(!Number.isFinite(value[key])||value[key]<0||value[key]>limit))throw new Error('变化或容差参数需要有效的非负数字。');
 if(value.minimum_event_interval_ms!==undefined&&!Number.isInteger(value.minimum_event_interval_ms))throw new Error('最小事件间隔必须为整数毫秒。');
 if(value.counter?.wrap_bits!==undefined&&(!Number.isInteger(value.counter.wrap_bits)||value.counter.wrap_bits<0||value.counter.wrap_bits>53))throw new Error('计数回绕位宽必须为 0–53 的整数。');
 if(value.calculation?.maximum_skew_ms!==undefined&&(!Number.isInteger(value.calculation.maximum_skew_ms)||value.calculation.maximum_skew_ms< -1||value.calculation.maximum_skew_ms>86400000))throw new Error('最大采样时差必须为 -1–86400000 ms 的整数。');
 if(record||value.content_type==='CHANGE_EVENT'||value.op!=='counter_increment'){
   delete value.increment_mode;delete value.increment;delete value.counter_increment;
 }
 if(record||value.content_type==='CHANGE_EVENT'){
   if(method)throw new Error('变化事件需要直接绑定单个遥测变量。');
   if(value.minimum_delta!==undefined&&isDiscrete(definition))throw new Error('最小变化量仅适用于数值遥测。');
   value.target_configured=false;value.value_source='ENGINEERING';value.op=record?'':'equal';value.tolerance_mode='none';for(const key of ['raw_target','raw_lower','raw_upper','_input_value','_input_lower','_input_upper'])delete value[key];if(record)value.content_type='STANDARD';return value;
 }
 delete value.minimum_delta;delete value.minimum_event_interval_ms;
  if(value.op==='counter_increment'){
    if(method)throw new Error('计数增加只支持单个遥测。');
    const type=definition?.dataType??value.telemetry_type??'';
    const width=Number(definition?.bitWidth)||Number(/^UInt(8|16|32|64)$/i.exec(type)?.[1]);
    if((type&&!/^(?:UInt(?:8|16|32|64)|BitField|Enum)$/i.test(type)) || definition?.bitFieldSigned || definition?.elementCount>1)
      throw new Error('计数增加须使用单个无符号整数遥测。');
    const mode=value.increment_mode??'exact';
    if(mode==='exact'){
      const count=Number(value._input_value??value.increment??value.counter_increment);
      if(!Number.isSafeInteger(count)||count<1)throw new Error('增加次数必须是正整数。');
      if(width>0&&count>=2**width)throw new Error('增加次数必须小于计数器模数（2 的 '+width+' 次方）。');
      value.increment=count;
    }else if(mode==='any'||mode==='none')delete value.increment;
    else throw new Error('请选择有效的计数判断方式。');
    delete value.counter_increment;
    for (const key of ['_input_value','_input_lower','_input_upper','value','values','lower','upper','raw_target','raw_lower','raw_upper','enum_label','counter','delta_operator','relative_tolerance','absolute_tolerance'])delete value[key];
    return {...value,value_source:'RAW',target_configured:true,tolerance_mode:'none'};
  }
  if(value.op==='counter_delta'&&method)throw new Error('相邻计数变化只支持单个遥测。');
 if(method){value.telemetry_name=methods.find(m=>m[0]===method)?.[1]??method;value.telemetry_type='Double';}
 const range=value.op==='between'||value.op==='outside';
 const keys=range?['lower','upper']:['value'];
 const texts=keys.map(key=>String(value['_input_'+key]??(value.target_configured===false?'':value.value_source==='RAW'?value[key==='value'?'raw_target':'raw_'+key]??'':value[key]??value.values?.[0]??'' )).trim());
 if(texts.some(text=>!text))throw new Error(range?'请完整设置上下限。':'请设置判据目标值。');
 const raw=texts.some(text=>/^0x/i.test(text));
 if(raw){
   if(value.op==='approximately_equal')value.op='equal';if(value.op==='approximately_not_equal')value.op='not_equal';
   if(method||value.op==='counter_delta')throw new Error('计算和计数变化判据不支持原码目标。');
   if(!texts.every(text=>/^0x[0-9a-f]+$/i.test(text)))throw new Error('原码目标须为完整的 0x 十六进制；范围上下限须同为原码。');
   if(texts.some(text=>BigInt(text)>0xffffffffffffffffn))throw new Error('原码目标超过 64 位整数范围。');
   if(range&&BigInt(texts[0])>BigInt(texts[1]))throw new Error('下限不能大于上限。');
   keys.forEach((key,i)=>value[key==='value'?'raw_target':'raw_'+key]=texts[i]);value.value_source='RAW';
 }else{
   const values=texts.map(Number);if(values.some(v=>!Number.isFinite(v)))throw new Error('判据目标必须为有效数字。');
   if(range&&values[0]>values[1])throw new Error('下限不能大于上限。');
   keys.forEach((key,i)=>value[key]=values[i]);value.value_source='ENGINEERING';
   if(value.op==='counter_delta'&&value.value<0)throw new Error('增量必须为非负数。');
   if(method==='SPREAD'){if(value.value<0)throw new Error('最大允许差值不能为负数。');value.op='less_equal';}
   const base=value.op==='approximately_equal'||value.op==='enum_equal'||value.op==='enum_in'?'equal':value.op==='approximately_not_equal'?'not_equal':value.op;
   if(['equal','not_equal'].includes(base)){
     const amount=value.tolerance_mode==='percentage'?value.relative_tolerance??0:value.absolute_tolerance??0;
     if(!isDiscrete(definition)&&value.tolerance_mode!=='none'&&(amount>0||value.tolerance_mode==='absolute_and_percentage'&&(value.relative_tolerance??0)>0||['approximately_equal','approximately_not_equal'].includes(value.op)))value.op=base==='equal'?'approximately_equal':'approximately_not_equal';
     else if(base==='equal'&&definition?.enumMapping?.[String(value.value)]!==undefined){value.op='enum_equal';value.enum_label=definition.enumMapping[String(value.value)];}
     else value.op=base;
   }
 }
 if(value.calculation?.maximum_skew_ms<0)delete value.calculation.maximum_skew_ms;
 value.target_configured=true;for(const key of ['value','lower','upper'])delete value['_input_'+key];return value;
}

export const truthText=(value?:string)=>({TRUE:'满足',FALSE:'不满足',INDETERMINATE:'无法判定',PASS:'通过',FAIL:'失败',STOPPED:'主动停止',DURATION_ELAPSED:'持续时间结束',END_CONDITION_REACHED:'结束条件满足'} as Json)[value??'']??value??'—';

export const isDiscrete=(d?:Json)=>!!d&&(Object.keys(d.enumMapping??{}).length>0||['Boolean','Enum','BitField'].includes(d.dataType));
export function switchOperand(draft:Json,method:string):Json {
 const current=draft.value.calculation?.method??'SINGLE',drafts={...draft.operandDrafts,[current]:copy(draft.value)};
 const value=copy(drafts[method]??draft.value);
 if(!drafts[method]){
  const ids=value.calculation?.telemetry_ids??(value.telemetry_id?[value.telemetry_id]:[]);
  if(method==='SINGLE'){
   delete value.calculation;
   value.telemetry_id=ids[0]??'';
  }else{
   value.calculation={method,telemetry_ids:ids};
   value.telemetry_id='';
   value.content_type='STANDARD';
   // A raw target has no engineering-value equivalent. Keep it in the single-variable draft only.
   if(value.value_source==='RAW'){
    value.value_source='ENGINEERING';
    value.target_configured=false;
    for(const key of ['raw_target','raw_lower','raw_upper','_input_value','_input_lower','_input_upper'])delete value[key];
   }
   if(['counter_delta','counter_increment'].includes(value.op)){
    value.op='equal';value.target_configured=false;
    delete value.increment;delete value._input_value;delete value.counter;delete value.delta_operator;
   }
   if(method==='SPREAD'){value.op='less_equal';value.tolerance_mode='none';}
  }
 }
 if(method!=='SINGLE'){delete value.increment_mode;delete value.counter_increment;}
 return {...draft,operandDrafts:drafts,value};
}
export function selectionBasket(current:string[],incoming:string[],max:number):string[]{const ids=[...new Set([...current,...incoming])];if(max&&ids.length>max)throw new Error('最多选择 '+max+' 项遥测，请先移除已有选择。');return ids;}
export function persistableProfile(profile:Json):Json {
 const visit=(v:any):void=>{if(typeof v==='number'&&!Number.isFinite(v))throw new Error('存在未填写或无效的数字，请检查当前规则和时间设置。');if(v&&typeof v==='object')Object.values(v).forEach(visit);};
 const p=copy(profile);for(const g of p.groups)for(const r of g.rules){clearModeDrafts(r);if(r.judgement_interval?.requirement==='PLOT_ONLY')validatePlot(r);}visit(p);return p;
}
