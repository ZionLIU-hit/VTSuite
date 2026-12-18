import type { TelecommandController } from './controller.js';
import type { DynamicsRow } from './dynamics-workbook.js';
import type { DynamicsSceneKind } from './dynamics-frames.js';
import type { TestBridge } from './pending.js';
import type { TcResult } from './remote.js';

export type SceneRow = DynamicsRow & {base:string};
export type SceneDraft = {
  kind:DynamicsSceneKind; ready:boolean; rows:SceneRow[]; names:string[]; key:string; baseName:string;
  name:string; saved:string; group:string; query:string; onlyChanged:boolean; cursor:number;
  edits:Map<number,string>; dirty:boolean; busy:string; notice:string; error:string; preview?:TcResult;
};
function empty(kind:DynamicsSceneKind):SceneDraft {
  return {kind,ready:false,key:'',name:'',saved:'',baseName:'',rows:[],names:[],group:'',query:'',onlyChanged:false,
    cursor:0,edits:new Map(),dirty:false,busy:'',notice:'',error:''};
}
export class SceneWorkspace {
  private drafts=new Map<string,SceneDraft>();
  private selected=new Map<string,DynamicsSceneKind>();
  private listeners=new Set<()=>void>();
  constructor(private tc:TelecommandController) {}
  subscribe=(fn:()=>void)=>{this.listeners.add(fn);return ()=>{this.listeners.delete(fn);};};
  private notify(){for(const fn of this.listeners)fn();}
  hasChanges(){return [...this.drafts.values()].some(d=>d.dirty);}
  get(model:string,kind=this.selected.get(model)??'dynamics'){
    const id=JSON.stringify([model,kind]);
    if(!this.drafts.has(id))this.drafts.set(id,empty(kind));
    return this.drafts.get(id)!;
  }
  choose(model:string,kind:DynamicsSceneKind){this.selected.set(model,kind);this.notify();}
  patch(model:string,patch:Partial<SceneDraft>,kind=this.get(model).kind){
    this.drafts.set(JSON.stringify([model,kind]),{...this.get(model,kind),...patch});this.notify();
  }
  edit(model:string,i:number,value:string){
    const state=this.get(model), edits=new Map(state.edits);
    if(value===state.rows[i].value) edits.delete(i);
    else edits.set(i,value);
    this.patch(model,{edits,preview:undefined,dirty:true,error:'',notice:''});
  }
  async run(model:string, action:'get'|'base'|'save'|'merge'|'restore'|'export'|'preview'|'generate',
      options:{name?:string;group?:string;dest?:'bin'|'pending'|'testing';testing?:TestBridge}={}, kind=this.get(model).kind){
    const d=this.get(model,kind);
    if(!model || d.busy || (action==='get' && d.ready))return;
    const set=(p:Partial<SceneDraft>)=>this.patch(model,p,d.kind);
    const name=(options.name??d.name).trim();
    const labels={get:'读取场景',base:'读取底表',save:'保存场景',merge:'合并参数',restore:'打开场景',export:'导出工作簿',preview:'校验参数',generate:'生成场景'};
    set({busy:labels[action],notice:'',error:''});
    try {
      if(options.dest==='testing' && (!options.testing || (await options.testing.commandDestination())?.modelId!==model))
        throw Error('请先在测试细则中选择当前型号。');
      const result=await this.tc.request('scene',{action,kind:d.kind,key:d.key,name,
        ...(options.group?{group:options.group}:{}),...(name===d.saved&&d.saved?{replace:true}:{}),
        ...(d.preview?{hash:d.preview.hash}:{}),changes:[...d.edits]},model);
      if(result.cancelled)return;
      if(result.empty){set({...empty(d.kind),ready:true});return;}
      if(result.rows){
        const rows:SceneRow[]=result.rows;
        let start=result.next;
        while(start!=null){
          const page=await this.tc.request('scene',{action:'page',kind:d.kind,key:result.key,start},model);
          rows.push(...page.rows); start=page.next;
        }
        const merged=action==='merge', restored=action==='restore';
        const title=restored ? name : merged ? (d.name || result.suggestion) : '';
        set({ ...empty(d.kind),key:result.key,rows,baseName:result.baseName,names:result.names,ready:true,
          name:title,saved:restored?name:merged?d.saved:'',dirty:merged,group:merged?d.group:'',
          notice:merged?'已合并 '+result.count+' 份工作簿，可筛选查看改动。':''});
      } else if(action==='save')set({name,saved:name,names:result.names,dirty:false,notice:'场景已保存'});
      else if(action==='export')set({notice:'已导出至 '+result.path});
      else if(action==='preview')set({preview:result,cursor:0});
      else if(action==='generate'){
        this.tc.catalogChanged(model);
        if(options.dest==='bin')set({notice:'已生成 '+result.count+' 帧 · '+result.path});
        else {
          if(this.tc.getSnapshot().modelId!==model)throw Error('型号已切换，已保存帧文件，未转入。');
          const ok=await this.tc.enqueueScene(result.parts,model,result.target,options.dest==='testing'?options.testing:undefined);
          if(ok){
            set({notice:options.dest==='testing'?'已转入测试细则':'已加入待发区',preview:undefined});
            if(options.dest==='pending')this.tc.patch({page:'catalog',mode:'bin'},model);
          }
        }
      }
      return true;
    } catch(e) {set({error:e instanceof Error?e.message:String(e)});}
    finally{set({busy:''});}
  }
}
