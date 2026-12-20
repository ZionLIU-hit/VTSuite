import { ownedPanel } from '../../vtsuite-library-ui/src/panel-ownership.js';
import selectionStyles from '../../vtsuite-telemetry-ui/src/selection-basket.css';
import { FloatingMessage, FloatingMessages } from '../../vtsuite-library-ui/src/floating-messages.js';
import { WorkbenchHeader } from '../../vtsuite-library-ui/src/workbench-header.js';
import { FeatureMark } from '../../vtsuite-library-ui/src/icons.js';
import { shouldMountPlugin } from '../../vtsuite-library-ui/src/standalone-window.js';
import {TemplateInsert} from './template-insert.js';
import React,{useEffect,useRef,useState,useSyncExternalStore} from 'react';
import type {Context} from '@deepseek-ai/cordis';
import type {MainPanelId} from '@deepseek-ai/dsh-client-ui-layout/client';
import type {} from '@deepseek-ai/dsh-api-remotes/client';
import type {} from '../../vtsuite-library-ui/src/workbench.js';
import { readMonitorReport, MonitorCompletions } from './report-items.js';
import {monitoringRemote} from './remote.js';
import {MonitorController,type MonitorState} from './controller.js';
import {copy,independent,modes,criteriaSummary,intervalSummary,truthText,type Json} from './model.js';
import {Modal,Choice,ProfileEditor,DialogErrorContext,type Picker} from './editor.js';
import styles from './styles.css';
import {eventStatus} from '../../vtsuite-events/src/presentation.js';
const PANEL='vtsuite-monitoring' as MainPanelId;
export const inject=['slots','layout','remote','vtsuiteWorkbench'];
const Mark=()=> <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M3 4h18v16H3zM5 13h3l2-6 4 10 2-4h3"/></svg>;
export async function apply(root:Context){if(!shouldMountPlugin(PANEL))return;await root.remote.$mount(monitoringRemote);root.inject(['remote.vtsuiteMonitoring','vtsuiteWorkbench'],mount);}
function mount(ctx:Context){
 const remote=ctx.remote as unknown as {vtsuiteMonitoring:{request(op:string,args:Json):Promise<{ok:boolean;value?:Json;error?:{message:string}}>}};
 const completions=new MonitorCompletions((modelId,profileId,sessionId)=>{
   if (w.report?.policy()==='auto' && c.getSnapshot().modelId===modelId)
     void openReport(profileId,sessionId,true);
 });
 const c:MonitorController=new MonitorController(async(op,args)=>{const r=await remote.vtsuiteMonitoring.request(op,args);if(!r.ok)throw new Error(r.error?.message??'状态监视连接失败');return r.value!;},(modelId,runtime)=>completions.observe(modelId,runtime));
 const w=ctx.vtsuiteWorkbench,library=w.library;
 const links=w.links??w;
 const openReport=(profileId:string,sessionId:string,automatic=false)=>{
   const modelId=c.getSnapshot().modelId;
   return c.run('读取监视报告',async()=>{
     const run=await readMonitorReport(c,modelId,profileId,sessionId);
     if (c.getSnapshot().modelId!==modelId)return;
     if (!w.report) throw new Error('请启用测试插件后查看报告。');
     if (!automatic && c.getSnapshot().dialog?.kind==='history')c.patch({dialog:undefined});
     w.report.open([run],automatic);
   });
 };
 const picker:Picker={get remote(){return links.telemetrySelection?.remote;},definitions:()=>links.telemetrySelection?.definitions()??[],browse:(max,ids,done,title)=>{
   const modelId=library.getSnapshot().selectedId;
   const selector=links.telemetrySelection;
   if(!selector || (!selector.remote && !selector.definitions(modelId).length)){
     c.patch({browsing:false,error:'请先在遥测显示中加载协议。'});
     return;
   }
   let ended=false;
   const finish=(rows:Json[]|null,restore=true)=>{
     if(ended)return;
     ended=true;
     done(rows);
     if(restore && library.getSnapshot().selectedId===modelId)ctx.layout.selectPanel(PANEL);
   };
   const error=selector.browse({max,ids,title:title??'选择监视遥测',allowEmpty:!title,completed:finish,cancelled:restore=>finish(null,restore)});
   if(error)c.patch({error},modelId);
 }};
 ctx.effect(()=>{const style=document.createElement('style');style.textContent=styles + '\n' + selectionStyles;document.head.append(style);
  const guard=()=>{
    if(!library.isPanelOwner(PANEL))return;
    const {editor,composer,browsing,busy}=c.getSnapshot();
    if(editor?.dirty||editor?.criterion||editor?.boundary||composer||browsing)return '请先保存或取消监视准则编辑。';
    if(busy&&busy!=='读取监视准则')return '请等待监视操作完成。';
  };
  const unregister=library.registerPanelGuard(PANEL,guard);
  let lastDirectoryRevision=library.getSnapshot().directoryRevision;
  const sync=()=>{
    if(library.isPanelOwner(PANEL)){
      const snapshot=library.getSnapshot();
      const switched=snapshot.selectedId!==c.getSnapshot().modelId;
      c.selectModel(snapshot.selectedId);
      if(snapshot.directoryRevision!==lastDirectoryRevision){
        lastDirectoryRevision=snapshot.directoryRevision;
        if(snapshot.selectedId&&!switched)void c.refresh();
      }
    }
    else if(!library.windows.config&&c.getSnapshot().modelId)c.releaseWindow();
  };
  const off=library.subscribe(sync);sync();
  let hiddenTicks=0;const timer=setInterval(()=>{if(!library.isPanelOwner(PANEL))return;if(typeof document!=='undefined'&&document.visibilityState==='hidden'){hiddenTicks=(hiddenTicks+1)%5;if(hiddenTicks!==0)return;}else hiddenTicks=0;void c.poll();},600);
  const background=setInterval(()=>{if(library.isPanelOwner(PANEL))void completions.checkBackground(c);},3000);w.monitoring={add:definitions=>{c.compose(definitions,'遥测显示');ctx.layout.selectPanel(PANEL);}};
  const unload=(event:BeforeUnloadEvent)=>{if(guard()){event.preventDefault();event.returnValue='';}};window.addEventListener('beforeunload',unload);
  return()=>{clearInterval(timer);clearInterval(background);off();unregister();style.remove();delete w.monitoring;window.removeEventListener('beforeunload',unload);};});
 function Explorer(){
   const s=useSyncExternalStore(c.subscribe,c.getSnapshot);
   const liveProfiles=s.profiles.filter(p=>p.runtime?.state!=='STOPPED');
   return <div className="vtsm-shell vtsm-explorer"><nav className="vtsm-sidebar" aria-label="判读资源管理器">
     <section className="vtsm-nav-group">
       <div className="vtsm-nav-head"><strong>活动判读</strong><small>{liveProfiles.length}</small></div>
       {liveProfiles.length ? liveProfiles.map(p=><button type="button" className={'vtsm-nav-item'+(s.selected===p.profile_id?' selected':'')} key={p.profile_id} onClick={()=>c.select(p.profile_id)}><span>{p.name}</span><small>{p.profile_id===s.selected?s.runtime.state:p.runtime.state}</small></button>)
         : <p className="vtsm-nav-empty">当前无运行中的判读</p>}
     </section>
     <section className="vtsm-nav-group">
       <div className="vtsm-nav-head"><strong>判读准则库</strong><span className="vtsm-nav-tools"><small>{s.profiles.length}</small><button type="button" className="vtsm-nav-icon" title="新建判读准则" aria-label="新建判读准则" disabled={!s.modelId} onClick={()=>c.open()}>＋</button></span></div>
       {s.profiles.length ? s.profiles.map(p=><button type="button" className={'vtsm-nav-item'+(s.selected===p.profile_id?' selected':'')} key={p.profile_id} onClick={()=>c.select(p.profile_id)} onDoubleClick={()=>c.open(p)}><span>{p.name}</span></button>)
         : <p className="vtsm-nav-empty">暂无判读准则</p>}
     </section>
     <section className="vtsm-nav-group">
       <div className="vtsm-nav-head"><strong>判读模板</strong><span className="vtsm-nav-tools"><button type="button" className="vtsm-nav-icon" title="新建模板文件夹" aria-label="新建模板文件夹" onClick={()=>c.patch({dialog:{kind:'template-folder',action:'add',name:''}})}>📁</button><button type="button" className="vtsm-nav-icon" title="管理模板" aria-label="管理模板" onClick={()=>c.patch({view:'templates'})}>⚙</button></span></div>
       {s.templates.length ? s.templates.map(t=><button type="button" className="vtsm-nav-item" key={t.templateId} onClick={()=>c.patch({view:'templates',dialog:{kind:'template-detail',template:t}})}><span>{t.folder?t.folder+' / ':''}{t.name}</span></button>)
         : <p className="vtsm-nav-empty">暂无判读模板</p>}
     </section>
   </nav></div>;
 }
 function Workspace(){const s=useSyncExternalStore(c.subscribe,c.getSnapshot),shared=useSyncExternalStore(library.subscribe,library.getSnapshot),profile=s.profiles.find(p=>p.profile_id===s.selected),model=shared.models.find(m=>m.id===s.modelId);const [ruleId,setRuleId]=useState(''),[selectedEvent,setSelectedEvent]=useState<Json>(),[sound,setSound]=useState(()=>localStorage.getItem('vtsuite-monitor-alarm-sound')==='true');const audio=useRef<AudioContext>(),seen=useRef(new Set<string>()),soundScope=useRef('');
  useEffect(()=>{const key=s.modelId+':'+s.selected;if(soundScope.current!==key){soundScope.current=key;seen.current=new Set(s.events.map(e=>e.event_id));return;}const fresh=s.events.filter(e=>!seen.current.has(e.event_id));for(const e of s.events)seen.current.add(e.event_id);if(sound&&audio.current&&fresh.some(e=>e.event_class==='ALARM'&&['ALARM_STARTED','ALARM_OCCURRED','COUNTER_INCREASED'].includes(e.kind))){const osc=audio.current.createOscillator(),gain=audio.current.createGain();osc.connect(gain);gain.connect(audio.current.destination);osc.frequency.value=880;gain.gain.value=.08;osc.start();osc.stop(audio.current.currentTime+.22);}},[s.events,sound,s.selected,s.modelId]);
  useEffect(()=>()=>{void audio.current?.close();},[]);
  const all=profile?.groups.flatMap((g:Json)=>g.rules.map((r:Json)=>({...r,group:g.name})))??[],rule=all.find((r:Json)=>r.rule_id===ruleId),snapshot=s.runtime.rules?.find((r:Json)=>r.ruleId===ruleId);
  useEffect(()=>{void c.refresh();},[s.modelId]);
  useEffect(()=>{setSelectedEvent(undefined);setRuleId('');},[s.selected,s.modelId]);
  const running=s.runtime.state==='RUNNING',paused=s.runtime.state==='PAUSED';
  return <DialogErrorContext.Provider value={s.error}><div className="vtsm-shell vt-message-anchor"><WorkbenchHeader kind="monitoring" model={model?.name}><button disabled={!s.modelId} onClick={()=>c.open()}>新建准则</button><button onClick={()=>c.patch({dialog:{kind:'import'}})}>打开准则文件…</button><button onClick={()=>void c.refresh()}>刷新</button></WorkbenchHeader>
   <FloatingMessages>{!s.dialog && <FloatingMessage text={s.error} tone="error" dismiss={()=>c.patch({error:''})}/>}</FloatingMessages>
   {s.profiles.length > 0 && <div className="vtsm-toolbar"><Choice label="当前准则" value={s.selected} items={s.profiles.map(p=>[p.profile_id,p.name])} onChange={id=>c.select(id)}/><button disabled={!profile||running||paused} onClick={()=>c.open(profile)}>编辑准则</button><button disabled={!profile||running||paused} onClick={()=>c.patch({dialog:{kind:'remove'}})}>删除</button><button disabled={!profile} onClick={()=>c.patch({dialog:{kind:'export',filename:(profile?.name??'monitor')+'.json'}})}>导出…</button><span className="vtsm-flex"/>{w.report && !running && !paused && <Choice label="结束后" value={w.report.policy()} items={[["manual","仅归档"],["preview","提示查看报告"],["auto","自动导出 Word"]]} onChange={value=>{w.report?.setPolicy(value as 'manual'|'preview'|'auto');c.patch({});}}/>}
   {running||paused?<><button onClick={()=>void c.control(paused?'resume':'pause')}>{paused?'继续判读':'暂停'}</button><button onClick={()=>c.patch({dialog:{kind:'confirm',title:'停止判读',message:'停止当前准则的判读？未结束的区间按主动停止记录，不视为判据失败。',action:()=>void c.control('stop')}})}>停止</button></>:<button disabled={!profile} className="primary" onClick={()=>void c.control('start')}>开始判读</button>}</div>}
   <div className="vtsm-workspace">
   <main className="vtsm-content">{s.view==='templates'?<><header className="vtsm-toolbar"><h3>监视模板</h3><button onClick={()=>c.patch({dialog:{kind:'template.import'}})}>导入模板…</button><button onClick={()=>c.patch({view:'overview'})}>返回准则</button></header><table><thead><tr><th>名称</th><th>分类</th><th>说明</th><th>操作</th></tr></thead><tbody>{s.templates.map(t=><tr key={t.templateId}><td>{t.name}</td><td>{t.folder}</td><td>{t.description}</td><td><button onClick={()=>c.patch({dialog:{kind:'template-detail',template:t}})}>查看</button><button onClick={()=>c.open(t.profile,t)}>编辑</button><button onClick={()=>c.patch({dialog:{kind:'template.export',templateId:t.templateId,filename:t.name+'.json'}})}>导出…</button><button onClick={()=>void c.instantiate(t.templateId)}>创建准则</button><button onClick={()=>c.patch({dialog:{kind:'template-remove',template:t}})}>删除</button></td></tr>)}</tbody></table>{s.folders.map(folder=><div key={folder} className="vtsm-actions"><span>{folder}</span><button onClick={()=>c.patch({dialog:{kind:'template-folder',action:'rename',name:folder,newName:folder}})}>重命名</button><button onClick={()=>c.patch({dialog:{kind:'template-folder',action:'remove',name:folder}})}>删除文件夹</button></div>)}</>:profile?<>
    <div className="vtsm-summary"><strong>{profile.name}</strong><span>{({RUNNING:'运行中',PAUSED:'已暂停',STOPPED:'未运行'} as Json)[s.runtime.state]??'未运行'}</span><span>已运行 {((s.runtime.elapsedMs??0)/1000).toFixed(1)} s</span>
    {w.report && w.report.policy()!=='manual' && s.runtime.state==='STOPPED' && s.runtime.sessionId && s.runtime.profileId===s.selected &&
      <button disabled={!!s.busy} onClick={()=>void openReport(s.selected,s.runtime.sessionId)}>查看报告</button>}
    <button onClick={()=>c.patch({dialog:{kind:'reminders'}})}>无更新提醒 {s.runtime.reminders?.length??0}</button><span className="vtsm-flex"/><button onClick={()=>c.patch({dialog:{kind:'template-save',name:profile.name,folder:'',profile:copy(profile)}})}>另存为模板…</button>{profile.metadata?.source_template_id&&<button disabled={running||paused} onClick={()=>c.patch({dialog:{kind:'confirm',title:'更新来源模板',message:'用当前准则更新来源模板？模板的稳定规则身份将保留。',action:()=>void c.run('更新模板',async()=>{await c.request('template.update',{templateId:profile.metadata.source_template_id,profile});await c.refresh();})}})}>更新来源模板</button>}<button onClick={()=>void c.run('读取历史记录',async()=>{const result=await c.request('sessions',{profileId:s.selected});c.patch({dialog:{kind:'history',sessions:result.sessions,events:[],offset:0}});})}>历史监视记录</button></div>
    {profile.validation?.status!=='OK'&&<div className="vtsm-validation"><strong>协议校验：{profile.validation?.status}</strong>{[...(profile.validation?.errors??[]),...(profile.validation?.warnings??[])].map((text:string,i:number)=><p key={i}>{text}</p>)}<button disabled={running||paused} onClick={()=>void c.run('绑定当前协议',async()=>{const r=await c.request('bind',{profile});c.open(r.profile);c.edit({dirty:true});})}>重新绑定当前协议…</button></div>}
    <section className="vtsm-section"><header><strong>准则总览</strong><span>{all.length} 条规则</span></header><div className="vtsm-overview-scroll"><table><thead><tr><th>分组 / 规则</th><th>判读模式</th><th>判读区间</th><th>状态</th><th>进展 / 原因</th></tr></thead><tbody>{all.map((r:Json)=>{const live=s.runtime.rules?.find((v:Json)=>v.ruleId===r.rule_id);return <tr key={r.rule_id} className={ruleId===r.rule_id?'selected':''} onClick={()=>setRuleId(r.rule_id)} onDoubleClick={()=>{c.open(profile);c.edit({selected:r.rule_id});}}><td>{r.group} / {r.name}</td><td>{modes.find(m=>m[0]===r.judgement_interval.requirement)?.[1]}</td><td>{intervalSummary(r)}</td><td className={live?.activeAlarm?'alarm':''}>{r.enabled?live?.stateText??'未运行':'已禁用'}</td><td>{live?.reason||truthText(live?.cycleResult)}</td></tr>;})}</tbody></table></div></section>
    {rule&&<section className="vtsm-section"><header><strong>{rule.name}</strong><span>{snapshot?.stateText??'未运行'}</span><button onClick={()=>{c.open(profile);c.edit({selected:rule.rule_id});}}>编辑</button>{snapshot?.activeAlarm&&!snapshot.acknowledged&&<button onClick={()=>void c.run('确认告警',async()=>{await c.request('acknowledge',{profileId:s.selected,eventId:snapshot.alarmEventId});await c.poll();})}>确认告警</button>}</header><p>{rule.description}</p><div className="vtsm-fields"><span>开始条件：{truthText(snapshot?.startTruth)}</span><span>结束条件：{truthText(snapshot?.endTruth)}</span><span>判读结果：{truthText(snapshot?.assertionTruth)}</span></div>{rule.assertion.criteria.map((v:Json)=><p key={v.criterion_id}>{criteriaSummary(v)}</p>)}{snapshot?.reason&&<p>{snapshot.reason}</p>}<details><summary>判读证据</summary><pre>{JSON.stringify(snapshot?.evidence??{},null,2)}</pre></details></section>}
    <section className="vtsm-section"><header><strong>事件记录</strong><span>最近 {s.events.length} 条</span><Choice label="事件筛选" value={s.eventCategory} items={[["all","全部"],["important","重要事件"],["alarms","告警"],["active","活动告警"],["pending","历史待确认"],["run","运行事件"]]} onChange={eventCategory=>{c.patch({eventCategory});void c.poll();}}/><button onClick={()=>void c.run('清空监视事件显示',async()=>{await c.request('clearEvents');await c.poll();})}>清空显示</button><label><input type="checkbox" checked={sound} onChange={e=>{const enabled=e.target.checked;setSound(enabled);localStorage.setItem('vtsuite-monitor-alarm-sound',String(enabled));if(enabled){audio.current??=new AudioContext();void audio.current.resume();}}}/>告警声音</label><button onClick={()=>void c.run('确认告警',async()=>{for(const event of s.events)if(event.event_class==='ALARM'&&!event.acknowledged)await c.request('acknowledge',{profileId:s.selected,eventId:event.event_id});await c.poll();})}>确认未确认告警</button></header><div className="vtsm-event-scroll"><table><thead><tr><th>时间</th><th>规则</th><th>事件</th><th>状态</th></tr></thead><tbody>{s.events.map(event=><tr key={event.event_id} onClick={()=>setSelectedEvent(event)}><td>{new Date(event.occurred_at_utc??event.recorded_at_utc??event.timestamp_utc).toLocaleString()}</td><td>{event.rule_name}</td><td>{eventStatus(event.kind)}</td><td>{event.acknowledged?'已确认':event.active?'活动':'已记录'}</td></tr>)}</tbody></table></div></section>
   </>:<div className="vtsm-empty"><Mark/><h2>判读</h2><p>加载遥测协议后创建判读准则，或从遥测显示页面右键加入判读。</p><div style={{display:'flex',gap:8,justifyContent:'center'}}><button className="primary" disabled={!s.modelId} onClick={()=>c.open()}>+ 新建判读准则</button>{s.templates.length>0&&<button onClick={()=>c.patch({view:'templates'})}>从模板创建</button>}</div></div>}</main></div>
   <w.EventLog modelId={s.modelId} modelCode={model?.code}/>
   {s.editor&&<ProfileEditor controller={c} state={s} picker={picker}/>}
   {s.composer&&<Composer controller={c} state={s}/>}
   {s.dialog&&<Dialogs controller={c} state={s} openReport={w.report?openReport:undefined} definitions={picker.definitions()} sources={shared.sources.filter(source=>source.modelId===s.modelId)}/>}
   {selectedEvent&&<Modal title="事件详情" onClose={()=>setSelectedEvent(undefined)} footer={<><button onClick={()=>void navigator.clipboard.writeText(JSON.stringify(selectedEvent,null,2))}>复制详情</button>{links.history&&<button onClick={()=>{links.history?.fromEvent({...selectedEvent,modelId:s.modelId});setSelectedEvent(undefined);}}>加入历史查询…</button>}{selectedEvent.event_class==='ALARM'&&!selectedEvent.acknowledged&&<button onClick={()=>void c.run('确认告警',async()=>{await c.request('acknowledge',{profileId:s.selected,eventId:selectedEvent.event_id});setSelectedEvent(undefined);await c.poll();})}>确认告警</button>}<button onClick={()=>setSelectedEvent(undefined)}>关闭</button></>}><strong>{selectedEvent.rule_name}</strong><p>{eventStatus(selectedEvent.kind)}</p><pre>{JSON.stringify(selectedEvent.evidence??selectedEvent,null,2)}</pre></Modal>}
  </div></DialogErrorContext.Provider>;
 }
 ctx.slots.inject('sidebar.panellist',()=>ctx.slots.register({name:'sidebar.panellist',id:PANEL,order:-88,label:'判读'},({ size }) => <FeatureMark kind="monitoring" size={size}/>));
 ctx.slots.inject('vtsuite.explorer',()=>ctx.slots.register({name:'vtsuite.explorer',id:PANEL},Explorer));
 ctx.slots.inject('main',()=>ctx.slots.register({name:'main',key:PANEL}, ownedPanel(library, PANEL, Workspace)));
}
function Composer({controller:c,state:s}:{controller:MonitorController;state:MonitorState}){const v=s.composer!,target=s.profiles.find(p=>p.profile_id===v.target);const update=(patch:Json)=>c.patch({composer:{...v,...patch}});return <Modal title="加入监视准则" onClose={()=>c.patch({composer:undefined})} footer={<><button onClick={()=>c.patch({composer:undefined})}>取消</button><button disabled={!v.definitions.length||(!v.target&&!v.name.trim())} onClick={()=>c.composed()}>进入准则编辑器</button></>}><Choice label="目标准则" value={v.target} items={[["","新建准则"],...s.profiles.filter(p=>p.runtime?.state==='STOPPED').map(p=>[p.profile_id,p.name])]} onChange={target=>update({target,groupId:''})}/>{!v.target&&<label>新名称<input value={v.name} onChange={e=>update({name:e.target.value})}/></label>}<Choice label="规则分组" value={v.groupId} items={[["","新建分组"],...(target?.groups??[]).map((g:Json)=>[g.group_id,g.name])]} onChange={groupId=>update({groupId})}/>{!v.groupId&&<label>新分组<input value={v.groupName} onChange={e=>update({groupName:e.target.value})}/></label>}<p>已选 {v.definitions.length} 项遥测；每项将生成一条目标待设置的规则。</p></Modal>;}
function Dialogs({controller:c,state:s,sources,definitions,openReport}:{openReport?:(profileId:string,sessionId:string)=>void;controller:MonitorController;state:MonitorState;sources:Json[];definitions:Json[]}){
 const d=s.dialog!,close=()=>c.patch({dialog:undefined}),patch=(v:Json)=>c.patch({dialog:{...d,...v}});const profile=s.profiles.find(p=>p.profile_id===s.selected);
 const perform=(label:string,fn:()=>Promise<void>)=>void c.run(label,fn);
 if(d.kind==='confirm')return <Modal title={d.title} onClose={close} footer={<><button onClick={close}>取消</button><button onClick={()=>{close();d.action();}}>确定</button></>}><p>{d.message}</p></Modal>;
 if(d.kind==='profile-save-as')return <Modal title={d.template?'监视模板另存为':'监视准则另存为'} onClose={close} footer={<><button onClick={close}>取消</button><button disabled={!d.name.trim()} onClick={()=>perform('另存监视准则',async()=>{const profile=independent(d.profile);profile.name=d.name;if(d.template)await c.request('template.save',{template:{name:d.name,description:profile.description,folder:d.template.folder,profile}});else await c.request('save',{profile});c.patch({dialog:undefined,editor:undefined,...(d.template?{}:{selected:profile.profile_id})});await c.refresh();})}>保存</button></>}><label>新准则名称<input value={d.name} onChange={e=>patch({name:e.target.value})}/></label></Modal>;
 if(d.kind==='close-editor')return <Modal title="保存监视准则修改" onClose={close} footer={<><button onClick={close}>取消</button><button onClick={()=>c.patch({editor:undefined,dialog:undefined})}>放弃修改</button><button onClick={()=>perform('保存',async()=>{await c.save(true);if(!c.getSnapshot().editor)close();})}>保存</button></>}><p>当前准则有未保存的修改。</p></Modal>;
 if(d.kind==='remove'||d.kind==='template-remove')return <Modal title="删除确认" onClose={close} footer={<><button onClick={close}>取消</button><button onClick={()=>perform('删除',async()=>{await c.request(d.kind==='remove'?'remove':'template.remove',d.kind==='remove'?{profileId:s.selected}:{templateId:d.template.templateId});close();if(d.kind==='remove')c.patch({selected:''});await c.refresh();})}>删除</button></>}><p>删除“{d.template?.name??profile?.name}”？历史监视记录仍保留。</p></Modal>;
 if(d.kind==='reminders')return <Modal wide title="当前准则无更新提醒" onClose={close} footer={<button onClick={close}>关闭</button>}><table><thead><tr><th>遥测</th><th>未更新时长</th><th>规则</th></tr></thead><tbody>{(s.runtime.reminders??[]).map((r:Json)=><tr key={r.telemetryId}><td>{r.name} ({r.telemetryId})</td><td>{r.elapsedMs/1000} s</td><td>{r.ruleIds.join('、')}</td></tr>)}</tbody></table></Modal>;
 if(d.kind==='template-save')return <Modal title="另存为监视模板" onClose={close} footer={<><button onClick={close}>取消</button><button onClick={()=>perform('保存模板',async()=>{await c.request('template.save',{template:{name:d.name,folder:d.folder,profile:d.profile}});close();await c.refresh();})}>保存</button></>}><label>名称<input value={d.name} onChange={e=>patch({name:e.target.value})}/></label><label>文件夹<input list="monitor-template-folders" value={d.folder} onChange={e=>patch({folder:e.target.value})}/><datalist id="monitor-template-folders">{s.folders.map(folder=><option key={folder}>{folder}</option>)}</datalist></label></Modal>;
 if(d.kind==='template-folder')return <Modal title="模板文件夹" onClose={close} footer={<><button onClick={close}>取消</button><button onClick={()=>perform('更新模板文件夹',async()=>{await c.request('template.folder',d);close();await c.refresh();})}>确定</button></>}><p>{d.action==='remove'?`删除文件夹 ${d.name}？`:'文件夹名称'}</p>{d.action!=='remove'&&<input value={d.action==='rename'?d.newName:d.name} onChange={e=>patch({[d.action==='rename'?'newName':'name']:e.target.value})}/>}</Modal>;
 if(d.kind==='insert-templates')return <TemplateInsert controller={c} state={s} definitions={definitions} onClose={close}/>;
 if(d.kind==='template-create')return <Modal wide title="基于模板创建监视准则" onClose={close} footer={<><button onClick={close}>取消</button><button disabled={!d.name.trim()} onClick={()=>{c.open({...d.profile,name:d.name});c.edit({dirty:true});}}>进入准则编辑器</button></>}><label>准则名称<input value={d.name} onChange={e=>patch({name:e.target.value})}/></label><table><thead><tr><th>规则</th><th>遥测匹配</th></tr></thead><tbody>{d.profile.groups.flatMap((g:Json)=>g.rules).map((r:Json)=><tr key={r.rule_id}><td>{r.name}</td><td>{r.assertion.criteria.map(criteriaSummary).join('；')}</td></tr>)}</tbody></table>{[...(d.validation?.errors??[]),...(d.validation?.warnings??[])].map((text:string,i:number)=><p key={i}>{text}</p>)}<p>未匹配的判据保留在草稿中；进入编辑器后可通过浏览选取重新绑定。</p></Modal>;
 if(d.kind==='template-detail')return <Modal wide title="监视模板" onClose={close} footer={<><button onClick={()=>{close();c.open(d.template.profile,d.template);}}>编辑模板</button><button onClick={()=>void c.instantiate(d.template.templateId)}>基于此模板创建准则</button><button onClick={close}>关闭</button></>}><h3>{d.template.name}</h3><p>{d.template.description}</p>{d.template.profile.groups.map((g:Json)=><section key={g.group_id}><strong>{g.name}</strong>{g.rules.map((r:Json)=><p key={r.rule_id}>{r.name} · {intervalSummary(r)} · {r.assertion.criteria.map(criteriaSummary).join('；')}</p>)}</section>)}</Modal>;
 if(d.kind==='history')return <Modal wide title="历史监视记录" onClose={close} footer={<><button disabled={!d.sessionId||d.offset===0} onClick={()=>perform('读取历史记录',async()=>{const offset=Math.max(0,d.offset-100),result=await c.request('events',{profileId:s.selected,sessionId:d.sessionId,offset,limit:100});patch({offset,events:result.events});})}>上一页</button><span>第 {Math.floor(d.offset/100)+1} 页</span><button disabled={!d.sessionId||d.events.length<100} onClick={()=>perform('读取历史记录',async()=>{const offset=d.offset+100,result=await c.request('events',{profileId:s.selected,sessionId:d.sessionId,offset,limit:100});patch({offset,events:result.events});})}>下一页</button>
   {openReport && <button disabled={!d.sessionId||!!s.busy||['RUNNING','PAUSED'].includes(d.sessions.find((entry:Json)=>entry.session_id===d.sessionId)?.state)}
     onClick={()=>openReport(s.selected,d.sessionId)}>查看报告</button>}
   <button disabled={!d.sessionId} onClick={()=>patch({kind:'exportEvents',filename:'monitor-events.jsonl'})}>导出本次运行…</button><button onClick={close}>关闭</button></>}><Choice label="运行记录" value={d.sessionId??''} items={[["","选择一次运行"],...d.sessions.map((session:Json)=>[session.session_id,session.started_at?new Date(session.started_at).toLocaleString():session.session_id])]} onChange={sessionId=>perform('读取历史记录',async()=>{if(!sessionId){patch({sessionId:'',offset:0,events:[]});return;}const result=await c.request('events',{profileId:s.selected,sessionId,limit:100});patch({sessionId,offset:0,events:result.events});})}/><table><thead><tr><th>时间</th><th>规则</th><th>事件</th></tr></thead><tbody>{d.events.map((e:Json)=><tr key={e.event_id}><td>{e.recorded_at_utc}</td><td>{e.rule_name}</td><td>{e.kind}</td></tr>)}</tbody></table></Modal>;
 if(d.kind==='export'||d.kind==='exportEvents'||d.kind==='import'||d.kind==='template.import'||d.kind==='template.export'){
  const dirs=sources.filter(source=>source.type==='directory'),sourceId=d.sourceId??dirs[0]?.id;
  return <Modal title={d.kind==='import'?'打开监视准则':'导出监视数据'} onClose={close} footer={<><button onClick={close}>取消</button><button disabled={!sourceId||!d.filename} onClick={()=>perform('读写监视文件',async()=>{if(d.kind==='import'||d.kind==='template.import'){const payload=btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify([sourceId,d.filename])))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/g,'');const r=await c.request(d.kind,{resourceId:'vts1.'+payload});close();c.open(r.template?.profile??r.profile,r.template);c.edit({dirty:true});}else{await c.request(d.kind,{templateId:d.templateId,profileId:s.selected,sessionId:d.sessionId,saveTo:{sourceId,relativePath:d.filename}});close();}})}>确定</button></>}><Choice label="型号已登记目录" value={sourceId??''} items={dirs.map(source=>[source.id,source.displayName||source.absolutePath])} onChange={sourceId=>patch({sourceId})}/><label>文件名 / 相对路径<input value={d.filename??''} onChange={e=>patch({filename:e.target.value})}/></label>{s.error&&<p role="alert">{s.error}</p>}</Modal>;
 }
 return null;
}
