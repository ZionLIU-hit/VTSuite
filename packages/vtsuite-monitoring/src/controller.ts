import { copy,newProfile,newRule,uid,persistableProfile,type Json } from './model.js';
export type Call=(op:string,args:Json)=>Promise<Json>;
export interface MonitorState {modelId:string;profiles:Json[];templates:Json[];folders:string[];selected:string;selectedTemplate:string;runtime:Json;events:Json[];eventCategory:string;error:string;busy:string;editor?:Json;composer?:Json;dialog?:Json;browsing:boolean;view:string;binding:Json;}
export class MonitorController {
  private listeners=new Set<()=>void>(); private states=new Map<string,MonitorState>(); private state:MonitorState;private polling=false;
  private epoch = 0;
  private reading = 0;
  private saving = new Set<string>();
  private current(epoch: number, id: string) { return epoch === this.epoch && id === this.state.modelId; }
  constructor(readonly call:Call, private readonly runtimeObserved?:(modelId:string,runtime:Json)=>void){this.state=this.fresh('');}
  fresh(modelId:string):MonitorState{return {modelId,profiles:[],templates:[],folders:[],selected:'',selectedTemplate:'',runtime:{},events:[],eventCategory:'all',error:'',busy:'',browsing:false,view:'overview',binding:{}};}
  getSnapshot=()=>this.state;
  subscribe=(fn:()=>void)=>{this.listeners.add(fn);return()=>{this.listeners.delete(fn);};};
  patch(p:Partial<MonitorState>,modelId=this.state.modelId){const state={...(this.states.get(modelId)??this.fresh(modelId)),...p,modelId};this.states.set(modelId,state);if(this.state.modelId===modelId){this.state=state;this.listeners.forEach(fn=>fn());}}
  releaseWindow() {
    this.epoch++;
    this.polling = false;
    this.states.clear();
    this.state = this.fresh('');
    this.listeners.forEach(fn => fn());
  }
  selectModel(modelId: string) {
    if (this.state.modelId === modelId) return;
    this.epoch++;
    this.polling = false;
    this.states.set(this.state.modelId, {...this.state, busy:''});
    this.state = this.states.get(modelId) ?? this.fresh(modelId);
    this.states.set(modelId, this.state);
    this.listeners.forEach(fn => fn());
    void this.refresh();
  }
  async request(op: string, args: Json = {}, modelId = this.state.modelId) {
    const epoch = this.epoch;
    if (!this.current(epoch,modelId)) throw new Error('当前型号已切换。');
    const result = await this.call(op,{...args,modelId});
    if (!this.current(epoch,modelId)) throw new Error('监视窗口已移交或型号已切换。');
    if (result.status !== 'OK') throw new Error(result.message ?? result.status);
    if (result.runtime) this.runtimeObserved?.(modelId,result.runtime);
    if (op === 'list') for (const profile of result.profiles ?? []) if (profile.runtime) this.runtimeObserved?.(modelId,profile.runtime);
    return result;
  }
  async run(label: string, fn: () => Promise<void>) {
    const id = this.state.modelId, epoch = this.epoch;
    this.patch({busy:label,error:''},id);
    try { await fn(); }
    catch (e) {
      if (!this.current(epoch,id)) return;
      const error=e instanceof Error?e.message:String(e);
      const rules=this.state.editor?.profile.groups.flatMap((g:Json)=>g.rules)??[];
      const invalid=rules.find((r:Json)=>r.name&&error.includes('“'+r.name+'”'));
      this.patch({error,...(invalid?{editor:{...this.state.editor,selected:invalid.rule_id}}:{})},id);
    } finally {
      if (this.current(epoch,id) && this.state.busy === label) this.patch({busy:''},id);
    }
  }
  async refresh() {
    const id = this.state.modelId, epoch = this.epoch, serial = ++this.reading;
    if (!id) return;
    await this.run('读取监视准则',async()=>{
      const [p,t]=await Promise.all([this.request('list',{},id),this.request('templates',{},id)]);
      if (!this.current(epoch,id) || serial !== this.reading) return;
      const current=this.state;
      const selected=p.profiles.some((x:Json)=>x.profile_id===current.selected)?current.selected:(p.profiles[0]?.profile_id||'');
      const selectedTemplate=t.templates.some((x:Json)=>x.templateId===current.selectedTemplate)?current.selectedTemplate:(t.templates[0]?.templateId||'');
      this.patch({profiles:p.profiles,templates:t.templates,folders:t.folders,binding:p.binding,selected,selectedTemplate},id);
    });
    if (this.current(epoch,id) && serial === this.reading) await this.poll();
  }
  async poll() {
    if (this.polling || !this.state.modelId || !this.state.selected) return;
    this.polling=true;
    const epoch=this.epoch, id=this.state.modelId, profileId=this.state.selected, category=this.state.eventCategory;
    const current = () => this.current(epoch,id) && this.state.selected===profileId && this.state.eventCategory===category;
    try {
      const [s,e]=await Promise.all([this.request('status',{profileId},id),this.request('events',{profileId,category},id)]);
      if (current()) this.patch({runtime:s.runtime,events:e.events},id);
    } catch(e) { if (current()) this.patch({error:String(e)},id); }
    finally { if(this.current(epoch,id))this.polling=false; }
  }
  select(id:string){this.patch({selected:id,runtime:{},events:[],view:'overview'});void this.poll();}
  selectTemplate(templateId:string){this.patch({selectedTemplate:templateId,view:'templates'});}
  openNewTemplate(folder=''){this.open(undefined,{name:'新判读模板',folder,description:''});}
  open(profile?:Json,template?:Json){const p=copy(profile??newProfile());if(template){p.name=template.name;p.description=template.description??'';}this.patch({editor:{draftId:uid('draft'),revision:0,profile:p,selected:p.groups[0]?.rules[0]?.rule_id??p.groups[0]?.group_id,selection:[],dirty:false,template,criterion:undefined,boundary:undefined},dialog:undefined,error:''});}
  edit(patch:Json) {
    const editor = this.state.editor;
    if (editor) this.patch({editor:{...editor,...patch,revision:editor.revision+1}});
  }
  modify(fn:(profile:Json)=>void){const p=copy(this.state.editor!.profile);fn(p);this.edit({profile:p,dirty:true});}
  async save(close=false) {
    const id=this.state.modelId, epoch=this.epoch, draft=this.state.editor;
    if (!draft || draft.criterion || draft.boundary || this.state.browsing || this.saving.has(draft.draftId)) return;
    this.saving.add(draft.draftId);
    try {
      await this.run('保存准则',async()=>{
        const profile=persistableProfile(draft.profile);
        const result = draft.template
          ? await this.request('template.save',{template:{...draft.template,name:profile.name,description:profile.description,profile}},id)
          : await this.request('save',{profile},id);
        const live = this.state.editor;
        if (!this.current(epoch,id) || !live || live.draftId !== draft.draftId) return;
        // A new template acquires its ID on the first save. Apply the ID to
        // the newer draft too, without replacing any of its editable fields.
        const templateId = draft.template && result.template?.templateId;
        const changed = live.revision !== draft.revision;
        this.patch({
          ...(draft.template ? templateId ? {selectedTemplate:templateId,view:'templates'} : {} : {selected:result.profile.profile_id,view:'overview'}),
          editor: close && !changed ? undefined : {
            ...live, dirty:changed && live.dirty,
            ...(templateId ? {template:{...live.template,templateId}} : {}),
          },
        },id);
        await this.refresh();
      });
    } finally { this.saving.delete(draft.draftId); }
  }
  async instantiate(templateId:string){await this.run('读取模板匹配结果',async()=>{const r=await this.request('template.instantiate',{templateId});this.patch({dialog:{kind:'template-create',profile:r.profile,validation:r.validation,name:r.profile.name}});});}
  async control(op:string){const id=this.state.selected;await this.run('更新监视状态',async()=>{await this.request(op,{profileId:id});await this.refresh();});}
  compose(definitions:Json[],page:string){this.patch({composer:{definitions:copy([...new Map(definitions.map(d=>[d.id,d])).values()]),page,target:'',name:'新监视准则',groupId:'',groupName:'常规监视'}});}
  composed(){const c=this.state.composer!;const p=copy(this.state.profiles.find(p=>p.profile_id===c.target)??newProfile());if(!c.target){p.name=c.name;p.groups=[];}let group=p.groups.find((g:Json)=>g.group_id===c.groupId);if(!group){group={group_id:uid('group'),name:c.groupName||'常规监视',rules:[]};p.groups.push(group);}group.rules.push(...c.definitions.map(newRule));this.patch({composer:undefined});this.open(p);this.edit({selected:group.rules.at(-c.definitions.length)?.rule_id,dirty:true});}
}
