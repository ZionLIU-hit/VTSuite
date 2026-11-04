export type Json = Record<string, any>;
export const copy = <T,>(v: T): T => structuredClone(v);
export const uid = (kind: string) => kind + '-' + crypto.randomUUID();
export const modes = [['CHECK_ONCE','单次判读'],['REACH','区间内达标'],['HOLD','持续监视'],['RECORD_CHANGES','仅记录变化']];
export const operations = [['equal','='],['not_equal','≠'],['greater','>'],['greater_equal','≥'],['less','<'],['less_equal','≤'],['between','范围内'],['outside','范围外'],['counter_delta','计数增量']];
export const methods = [['SINGLE','单个遥测'],['SUM','求和'],['DIFFERENCE','作差'],['NORM','模长'],['ABS','绝对值'],['MAX','最大值'],['MIN','最小值'],['SPREAD','多变量一致性']];
export function newCriterion(d?: Json): Json { return { criterion_id:uid('criterion'),telemetry_id:d?.id ?? '',telemetry_name:d?.name ?? '',telemetry_type:d?.dataType ?? '',op:'greater_equal',target_configured:false,value_source:'ENGINEERING',content_type:'STANDARD',tolerance_mode:'none' }; }
export function newRule(d?:Json):Json {return {rule_id:uid('rule'),name:d?.name || '新监视规则',description:'',enabled:true,severity:'WARNING',alarm_action:'ALARM',alarm_direction:'WHEN_FALSE',judgement_interval:{requirement:'CHECK_ONCE',start:{type:'IMMEDIATE',entry_window_ms:500,logic:'AND',criteria:[]},end:{type:'SESSION_END',duration_ms:50000,logic:'AND',criteria:[]}},assertion:{logic:'AND',criteria:d?[newCriterion(d)]:[]},timing:{start_delay_ms:0,continuous_satisfaction_ms:0,abnormal_confirm_ms:0,recovery_confirm_ms:0}};}
export function newProfile():Json {return {document_type:'vtm.monitoring-profile',schema_version:'1.0',profile_id:uid('profile'),name:'新监视准则',description:'',version:'1.0',groups:[{group_id:uid('group'),name:'常规监视',rules:[]}],update_reminder:{enabled:false,threshold_seconds:10}};}
export function independent(value:Json):Json {const v=copy(value);if(v.profile_id)v.profile_id=uid('profile');if(v.group_id)v.group_id=uid('group');if(v.rule_id)v.rule_id=uid('rule');if(v.criterion_id)v.criterion_id=uid('criterion');if(v.groups)v.groups=v.groups.map(independent);if(v.rules)v.rules=v.rules.map(independent);if(v.assertion)v.assertion.criteria=v.assertion.criteria.map(independent);if(v.judgement_interval)for(const end of ['start','end'])v.judgement_interval[end].criteria=v.judgement_interval[end].criteria.map(independent);return v;}
export function criteriaSummary(c:Json):string {const target=c.target_configured===false?'待设置':c.value_source==='RAW'?c.raw_target??`${c.raw_lower} ～ ${c.raw_upper}`:c.op==='between'||c.op==='outside'?`${c.lower} ～ ${c.upper}`:c.value??c.values?.join('、')??'';return `${c.calculation?methods.find(m=>m[0]===c.calculation.method)?.[1]+'('+c.calculation.telemetry_ids.join(', ')+')':c.telemetry_name||c.telemetry_id} ${c.content_type==='CHANGE_EVENT'?'变化事件':(operations.find(op=>op[0]===c.op)?.[1]??({approximately_equal:'=',approximately_not_equal:'≠',enum_equal:'=',enum_in:'属于'} as Json)[c.op]??c.op)+' '+target}${c.tolerance_mode==='percentage'?'（容差 '+(c.relative_tolerance??0)*100+'%）':c.tolerance_mode==='absolute'?'（容差 ±'+(c.absolute_tolerance??0)+'）':''}`;}
export function intervalSummary(r:Json):string {const i=r.judgement_interval;return `${i.start.type==='IMMEDIATE'?'立即开始':'条件满足'} → ${{SESSION_END:'本次监视结束',START_FALSE:'开始条件不再满足',CONDITION:'结束条件满足',DURATION:`${i.end.duration_ms/1000} s`}[i.end.type as string]??i.end.type}`;}
export function changeMode(rule:Json,mode:string):Json {const r=copy(rule),before=r.judgement_interval.requirement;r.judgement_interval.requirement=mode;if(mode==='RECORD_CHANGES'&&before!==mode){r._comparison=copy(r.assertion.criteria);r.assertion.criteria=r._changes??r.assertion.criteria.flatMap((c:Json)=>(c.calculation?.telemetry_ids??[c.telemetry_id]).map((id:string)=>({...newCriterion(),telemetry_id:id,telemetry_name:c.telemetry_id===id?c.telemetry_name:'',target_configured:false})));}else if(before==='RECORD_CHANGES'&&mode!==before){r._changes=copy(r.assertion.criteria);r.assertion.criteria=r._comparison??r.assertion.criteria.map((c:Json)=>({...c,op:'greater_equal',target_configured:false}));}return r;}
export function normalizeCriterion(input:Json,record=false,definition?:Json):Json {
 const value=copy(input),method=value.calculation?.method;
 const ids=method?value.calculation.telemetry_ids:value.telemetry_id?[value.telemetry_id]:[];
 if(!ids.length||new Set(ids).size!==ids.length)throw new Error('请选择有效且不重复的遥测变量。');
 if(method==='DIFFERENCE'&&ids.length!==2||method==='ABS'&&ids.length!==1||method==='SPREAD'&&ids.length<2)throw new Error('所选遥测数量不符合计算方式要求。');
 if(!method&&/Array|String|Bytes/.test(definition?.dataType??''))throw new Error('请选择受支持的数值或状态遥测变量。');
 if(record||value.content_type==='CHANGE_EVENT'){
   if(method)throw new Error('变化事件需要直接绑定单个遥测变量。');
   value.target_configured=false;if(record)value.content_type='STANDARD';return value;
 }
 const range=value.op==='between'||value.op==='outside';
 const keys=range?['lower','upper']:['value'];
 const texts=keys.map(key=>String(value['_input_'+key]??(value.target_configured===false?'':value.value_source==='RAW'?value[key==='value'?'raw_target':'raw_'+key]??'':value[key]??value.values?.[0]??'' )).trim());
 if(texts.some(text=>!text))throw new Error(range?'请完整设置上下限。':'请设置判据目标值。');
 const raw=texts.some(text=>/^0x/i.test(text));
 if(raw){
   if(value.op==='approximately_equal')value.op='equal';if(value.op==='approximately_not_equal')value.op='not_equal';
   if(method)throw new Error('计算判据不支持原码目标。');
   if(!texts.every(text=>/^0x[0-9a-f]+$/i.test(text)))throw new Error('原码目标须为完整的 0x 十六进制；范围上下限须同为原码。');
   if(texts.some(text=>BigInt(text)>0xffffffffffffffffn))throw new Error('原码目标超过 64 位整数范围。');
   if(range&&BigInt(texts[0])>BigInt(texts[1]))throw new Error('下限不能大于上限。');
   keys.forEach((key,i)=>value[key==='value'?'raw_target':'raw_'+key]=texts[i]);value.value_source='RAW';
 }else{
   const values=texts.map(Number);if(values.some(v=>!Number.isFinite(v)))throw new Error('判据目标必须为有效数字。');
   if(range&&values[0]>values[1])throw new Error('下限不能大于上限。');
   keys.forEach((key,i)=>value[key]=values[i]);value.value_source='ENGINEERING';
   if(method==='SPREAD')value.op='less_equal';
   const base=value.op==='approximately_equal'||value.op==='enum_equal'||value.op==='enum_in'?'equal':value.op==='approximately_not_equal'?'not_equal':value.op;
   if(['equal','not_equal'].includes(base)){
     const amount=value.tolerance_mode==='percentage'?value.relative_tolerance??0:value.absolute_tolerance??0;
     if(value.tolerance_mode!=='none'&&amount>0)value.op=base==='equal'?'approximately_equal':'approximately_not_equal';
     else if(base==='equal'&&definition?.enumMapping?.[String(value.value)]!==undefined){value.op='enum_equal';value.enum_label=definition.enumMapping[String(value.value)];}
     else value.op=base;
   }
 }
 if(value.calculation?.maximum_skew_ms<0)delete value.calculation.maximum_skew_ms;
 value.target_configured=true;for(const key of ['value','lower','upper'])delete value['_input_'+key];return value;
}

export const truthText=(value?:string)=>({TRUE:'满足',FALSE:'不满足',INDETERMINATE:'无法判定',PASS:'通过',FAIL:'失败',STOPPED:'主动停止',DURATION_ELAPSED:'持续时间结束',END_CONDITION_REACHED:'结束条件满足'} as Json)[value??'']??value??'—';
