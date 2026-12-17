import { copy,newProfile,newRule,uid,persistableProfile,type Json } from './model.js';
export type Call=(op:string,args:Json)=>Promise<Json>;
export interface MonitorState {modelId:string;profiles:Json[];templates:Json[];folders:string[];selected:string;runtime:Json;events:Json[];eventCategory:string;error:string;busy:string;editor?:Json;composer?:Json;dialog?:Json;browsing:boolean;view:string;binding:Json;}
export class MonitorController {
  private listeners=new Set<()=>void>(); private states=new Map<string,MonitorState>(); private state:MonitorState;private polling=false;
  constructor(readonly call:Call, private readonly runtimeObserved?:(modelId:string,runtime:Json)=>void){this.state=this.fresh('');}
  fresh(modelId:string):MonitorState{return {modelId,profiles:[],templates:[],folders:[],selected:'',runtime:{},events:[],eventCategory:'all',error:'',busy:'',browsing:false,view:'overview',binding:{}};}
  getSnapshot=()=>this.state;
  subscribe=(fn:()=>void)=>{this.listeners.add(fn);return()=>{this.listeners.delete(fn);};};
  patch(p:Partial<MonitorState>,modelId=this.state.modelId){const state={...(this.states.get(modelId)??this.state),...p};this.states.set(modelId,state);if(this.state.modelId===modelId){this.state=state;this.listeners.forEach(fn=>fn());}}
  releaseWindow(){this.selectModel('');this.states.clear();}
  selectModel(modelId:string){if(this.state.modelId===modelId)return;this.states.set(this.state.modelId,this.state);this.state=this.states.get(modelId)??this.fresh(modelId);this.listeners.forEach(fn=>fn());void this.refresh();}
  async request(op:string,args:Json={},modelId=this.state.modelId){const result=await this.call(op,{...args,modelId});if(result.status!=='OK')throw new Error(result.message??result.status);
    if (result.runtime) this.runtimeObserved?.(modelId,result.runtime);
    if (op==='list') for (const profile of result.profiles) if (profile.runtime) this.runtimeObserved?.(modelId,profile.runtime);
    return result;}
  async run(label:string,fn:()=>Promise<void>){const id=this.state.modelId;this.patch({busy:label,error:''},id);try{await fn();}catch(e){const error=e instanceof Error?e.message:String(e);const state=this.states.get(id)??this.state;const rules=state.editor?.profile.groups.flatMap((g:Json)=>g.rules)??[];const invalid=rules.find((r:Json)=>r.name&&error.includes('“'+r.name+'”'));this.patch({error,...(invalid?{editor:{...state.editor,selected:invalid.rule_id}}:{})},id);}finally{this.patch({busy:''},id);}}
  async refresh(){const id=this.state.modelId;if(!id)return;await this.run('读取监视准则',async()=>{const [p,t]=await Promise.all([this.request('list',{},id),this.request('templates',{},id)]);const current=this.states.get(id)??this.state;this.patch({profiles:p.profiles,templates:t.templates,folders:t.folders,binding:p.binding,selected:current.selected||p.profiles[0]?.profile_id||''},id);});await this.poll();}
  async poll(){if(this.polling||!this.state.modelId||!this.state.selected)return;this.polling=true;const id=this.state.modelId,profileId=this.state.selected;try{const [s,e]=await Promise.all([this.request('status',{profileId},id),this.request('events',{profileId,category:this.state.eventCategory},id)]);if(this.state.modelId===id&&this.state.selected===profileId)this.patch({runtime:s.runtime,events:e.events});}catch(e){this.patch({error:String(e)},id);}finally{this.polling=false;}}
  select(id:string){this.patch({selected:id,runtime:{},events:[],view:'overview'});void this.poll();}
  open(profile?:Json,template?:Json){const p=copy(profile??newProfile());if(template){p.name=template.name;p.description=template.description??'';}this.patch({editor:{profile:p,selected:p.groups[0]?.rules[0]?.rule_id??p.groups[0]?.group_id,selection:[],dirty:false,template,criterion:undefined,boundary:undefined},dialog:undefined,error:''});}
  edit(patch:Json){if(this.state.editor)this.patch({editor:{...this.state.editor,...patch}});}
  modify(fn:(profile:Json)=>void){const p=copy(this.state.editor!.profile);fn(p);this.edit({profile:p,dirty:true});}
  async save(close=false){const id=this.state.modelId,e=this.state.editor;if(!e||e.criterion||e.boundary||this.state.browsing)return;await this.run('保存准则',async()=>{const profile=persistableProfile(e.profile);if(e.template){await this.request('template.save',{template:{...e.template,name:profile.name,description:profile.description,profile}},id);}else{const r=await this.request('save',{profile},id);this.patch({selected:r.profile.profile_id},id);}this.patch({editor:close?undefined:{...e,dirty:false}},id);await this.refresh();});}
  async instantiate(templateId:string){await this.run('读取模板匹配结果',async()=>{const r=await this.request('template.instantiate',{templateId});this.patch({dialog:{kind:'template-create',profile:r.profile,validation:r.validation,name:r.profile.name}});});}
  async control(op:string){const id=this.state.selected;await this.run('更新监视状态',async()=>{await this.request(op,{profileId:id});await this.refresh();});}
  compose(definitions:Json[],page:string){this.patch({composer:{definitions:copy([...new Map(definitions.map(d=>[d.id,d])).values()]),page,target:'',name:'新监视准则',groupId:'',groupName:'常规监视'}});}
  composed(){const c=this.state.composer!;const p=copy(this.state.profiles.find(p=>p.profile_id===c.target)??newProfile());if(!c.target){p.name=c.name;p.groups=[];}let group=p.groups.find((g:Json)=>g.group_id===c.groupId);if(!group){group={group_id:uid('group'),name:c.groupName||'常规监视',rules:[]};p.groups.push(group);}group.rules.push(...c.definitions.map(newRule));this.patch({composer:undefined});this.open(p);this.edit({selected:group.rules.at(-c.definitions.length)?.rule_id,dirty:true});}
}
