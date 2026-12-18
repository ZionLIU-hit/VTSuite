import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, lstat, readFile, writeFile, readdir, rename, rm, mkdtemp, unlink } from 'node:fs/promises';
import { resourceId, sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { dynamicsFrames, type DynamicsSceneKind } from './dynamics-frames.js';
import { readDynamicsWorkbook, writeDynamicsWorkbook, encodeDynamicsPayload, mergeDynamicsWorkbook,
  validateDynamicsValue, type DynamicsWorkbook } from './dynamics-workbook.js';
import { readSimulatorWorkbook, writeSimulatorWorkbook, encodeSimulatorPayload, mergeSimulatorWorkbook,
  validateSimulatorValue } from './simulator-workbook.js';

type Session = { base: DynamicsWorkbook; book: DynamicsWorkbook; baseName:string; version:string; key:string };
type Args = Record<string, unknown>;
export type ScenePart = { resourceId:string; hash:string; name:string; size:number };
type Register = (parts: ScenePart[], target:'standard') => Promise<void>;
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const missing = (error:unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const categories = { dynamics:'神州动力学', obd:'模拟源' };
function nameOf(value:unknown) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 56 ||
      /[\\/:*?"<>|\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value.trim()))
    throw Error('请输入有效的场景名，最多 56 个字符。');
  return value.trim();
}
async function dir(root:string, parts:string[], signal:AbortSignal) {
  let parent=await sourceRoot({absolutePath:root,type:'directory'},signal);
  for(const part of parts) {
    const next=path.join(parent,part);
    await mkdir(next).catch(e=>{if(e.code!=='EEXIST')throw e;});
    parent=await sourceRoot({absolutePath:next,type:'directory'},signal);
    if(path.relative(next,parent))throw Error('场景目录不能重定向。');
  }
  return parent;
}
async function load(file:string,signal:AbortSignal) {
  const stat=await lstat(file);
  if(!stat.isFile() || stat.isSymbolicLink() || stat.size>32*1024*1024)throw Error('请选择不超过 32 MiB 的普通文件。');
  return readFile(file,{signal});
}
async function atomic(file:string, bytes:Uint8Array|string, signal:AbortSignal) {
  const temp=file+'.'+randomUUID()+'.tmp';
  try {
    await writeFile(temp,bytes,{flag:'wx', signal});
    signal.throwIfAborted();
    await rename(temp,file);
  } finally {await unlink(temp).catch(e=>{if(!missing(e))throw e;});}
}
function apply(book:DynamicsWorkbook, changes:unknown) {
  if(!Array.isArray(changes) || changes.length>book.rows.length)throw Error('场景修改内容无效。');
  const rows=book.rows.slice();
  for(const item of changes){
    if(!Array.isArray(item) || item.length!==2 || !Number.isSafeInteger(item[0]) || !rows[item[0]] ||
        typeof item[1]!=='string' || item[1].length>4096) throw Error('场景参数行或值无效。');
    rows[item[0]]={...rows[item[0]],value:item[1]};
  }
  return {...book,rows};
}
function changes(base:DynamicsWorkbook, book:DynamicsWorkbook) {
  return book.rows.flatMap((r,i)=>r.value===base.rows[i].value?[]:[[i,r.value]]);
}
function clean(book:DynamicsWorkbook,kind:DynamicsSceneKind) {
  const validate=kind==='dynamics'?validateDynamicsValue:validateSimulatorValue;
  for(const row of book.rows) {
    const error=validate(row);
    if(error)throw Error(row.group+' / '+row.name+' · '+error);
  }
}
function page(s:Session, start=0) {
  if(!Number.isSafeInteger(start)||start<0||start>s.book.rows.length)throw Error('场景页码无效。');
  let size=0;
  const rows=[];
  for(let i=start;i<s.book.rows.length;i++){
    const item={...s.book.rows[i],base:s.base.rows[i].value};
    const bytes=Buffer.byteLength(JSON.stringify(item));
    if(bytes>500000)throw Error('单行参数过大，请检查底表。');
    if(size+bytes>500000)break;
    size+=bytes;rows.push(item);
  }
  const next=start+rows.length;
  return {status:'OK',key:s.key,baseName:s.baseName,totalBytes:s.base.totalBytes,rows,
    next:next<s.book.rows.length?next:null};
}

// Drafts are tied to the exact workbook. Selecting another model or replacing
// the workbook can never apply an older row index to a different set of fields.
export class SceneStore {
  private sessions = new Map<string,Session>();
  private locks = new Set<string>();
  async request(scope:NativeModelScope, args:Args, signal:AbortSignal,
      pick:(multiple:boolean)=>Promise<string[]>, register:Register):Promise<Record<string,any>> {
    if(scope.actor.kind!=='ui'||!scope.rootPath)throw Error('请从已设置主目录的型号打开动力学场景。');
    const kind=args.kind;
    if(kind!=='dynamics' && kind!=='obd')throw Error('场景类型无效。');
    const id=JSON.stringify([scope.modelId,scope.rootPath,kind]);
    if(this.locks.has(id))throw Error('正在处理同一场景，请稍后重试。');
    this.locks.add(id);
    try {
      const root=scope.rootPath;
      const home=await dir(root,['.vtsuite','scenes',kind],signal);
      const file=path.join(home,'active.json');
      const pointer=await load(file,signal).catch(e=>{if(!missing(e))throw e;});
      const stored=pointer && JSON.parse(pointer.toString('utf8'));
      const action=args.action;
      let session=this.sessions.get(id);
      const read=kind==='dynamics'?readDynamicsWorkbook:readSimulatorWorkbook;
      if(action==='base' || (action==='get' && (!session || stored?.version!==session.version))) {
        let bytes:Buffer, baseName:string;
        if(action==='base'){
          const [input]=await pick(false);
          if(!input)return {status:'OK',cancelled:true};
          if(!/\.xlsx$/i.test(input))throw Error('请选择 XLSX 底表。');
          bytes=await load(input,signal);baseName=path.basename(input);
        } else {
          if(!stored)return {status:'OK',empty:true};
          if(!/^[a-f0-9]{64}$/.test(stored.version))throw Error('底表索引无效。');
          bytes=await load(path.join(home,stored.version+'.xlsx'),signal);
          if(sha(bytes)!==stored.version)throw Error('底表已改变，请重新加载。');
          baseName=stored.baseName;
        }
        const base=await read(bytes);
        if(base.partial || !base.rows.length)throw Error('请先加载完整底表，分组文件用“导入场景”打开。');
        const version=sha(bytes);
        if(action==='base') {
          await atomic(path.join(home,version+'.xlsx'),bytes,signal);
          await atomic(file,JSON.stringify({baseName,version}),signal);
        }
        session={base,book:base,baseName,version,key:randomUUID()};
        this.sessions.set(id,session);
      }
      if(!session)throw Error('请先加载底表。');
      if(action!=='get' && action!=='base' && (args.key!==session.key || stored?.version!==session.version))
        throw Error('底表或场景已变化，请重新打开。');
      if(action==='page')return page(session,Number(args.start));
      const saved=await dir(home,[session.version],signal);
      const names=async()=>(await readdir(saved,{withFileTypes:true})).filter(f=>f.isFile()&&f.name.endsWith('.json'))
        .map(f=>f.name.slice(0,-5)).sort((a,b)=>a.localeCompare(b,'zh-CN'));
      if(action==='base'||action==='get')return {...page(session),names:await names()};
      if(action==='restore') {
        const book=args.name ? apply(session.base,JSON.parse((await load(path.join(saved,nameOf(args.name)+'.json'),signal)).toString('utf8'))) : session.base;
        session.book=book;session.key=randomUUID();
        return {...page(session),names:await names()};
      }
      let book=apply(session.book,args.changes??[]);
      const group=typeof args.group==='string' && args.group?args.group:undefined;
      if(group&&!book.rows.some(r=>r.group===group))throw Error('未找到所选分组。');
      if(action==='merge'){
        const inputs=await pick(kind==='dynamics' && !group);
        if(!inputs.length)return {status:'OK',cancelled:true};
        if(inputs.length>100)throw Error('每次最多选择 100 个场景文件。');
        const merge=kind==='dynamics'?mergeDynamicsWorkbook:mergeSimulatorWorkbook;
        for(const input of inputs){
          if(!/\.xlsx$/i.test(input))throw Error('场景导入只接受 XLSX 文件。');
          book=merge(book,await read(await load(input,signal)),group);
        }
        session.book=book;session.key=randomUUID();
        return {...page(session),names:await names(),suggestion:path.parse(inputs[0]).name.slice(0,56),count:inputs.length};
      }
      const name=nameOf(args.name);
      clean(book,kind);
      if(action==='save'){
        const target=path.join(saved,name+'.json');
        if(!args.replace && (await names()).some(n=>n.toLowerCase()===name.toLowerCase()))throw Error('场景同名，请另取名称或先打开已有场景。');
        await atomic(target,JSON.stringify(changes(session.base,book)),signal);
        return {status:'OK',names:await names()};
      }
      if(action==='export'){
        const bytes=await (kind==='dynamics'?writeDynamicsWorkbook:writeSimulatorWorkbook)(book,group);
        const directory=await dir(root,['工程资料','动力学场景',categories[kind]],signal);
        const stem=name+(group?'-'+group.replace(/[\\/:*?"<>|\x00-\x1f]/g,'_').slice(0,48):'');
        for(let i=1;i<10000;i++){
          const target=path.join(directory,stem+(i===1?'':'-'+i)+'.xlsx');
          try {await writeFile(target,bytes,{flag:'wx',signal});return {status:'OK',path:target};}
          catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
        }
        throw Error('同名文件过多，请修改场景名。');
      }
      if(action!=='generate' && action!=='preview')throw Error('未知场景操作。');
      const payload=(kind==='dynamics'?encodeDynamicsPayload:encodeSimulatorPayload)(book);
      const frames=dynamicsFrames(payload,kind);
      if(!frames.length || frames.length>1000)throw Error('场景为空或分帧数超过 1000。');
      const hash=sha(payload);
      const preview={status:'OK',hash,count:frames.length,length:payload.length,bytes:frames.reduce((n,f)=>n+f.length,0),
        first:Buffer.from(frames[0].slice(0,48)).toString('hex').toUpperCase()};
      if(action==='preview')return preview;
      if(args.hash!==hash)throw Error('场景内容已更改，请重新预览。');
      // Legacy workset field only. The scene kind describes the workbook and frame layout.
      const target='standard' as const;
      const source=scope.sources.find(s=>s.modelId===scope.modelId&&s.type==='directory'&&s.resourceKind==='command_library'
        && !path.relative(path.join(root,'指令'),s.absolutePath));
      if(!source)throw Error('请先登记本型号的“指令”目录。');
      const base=await sourceRoot(source,signal);
      const parent=await dir(base,['动力学场景',categories[kind]],signal);
      const folder=name+'_'+hash.slice(0,12).toUpperCase();
      const destination=path.join(parent,folder);
      const parts:ScenePart[]=[];
      const stage=await mkdtemp(path.join(root,'.scene-'));
      try {
        for (const [i,bytes] of frames.entries()) {
          const seq=String(i+1).padStart(4,'0');
          const leaf=seq+'.bin';
          await writeFile(path.join(stage,leaf),bytes,{flag:'wx',signal});
          parts.push({resourceId:resourceId(source.id,path.relative(base,path.join(destination,leaf)).replaceAll('\\','/')),
            hash:sha(bytes),size:bytes.length,name:name+' · '+seq+'/'+frames.length});
        }
        signal.throwIfAborted();
        try {await rename(stage,destination);}
        catch(error){
          if(!['EEXIST','ENOTEMPTY','EPERM','EACCES'].includes((error as NodeJS.ErrnoException).code??''))throw error;
          await sourceRoot({absolutePath:destination,type:'directory'},signal);
          for(const [i,p] of parts.entries()){
            const leaf=String(i+1).padStart(4,'0')+'.bin';
            if(sha(await load(path.join(destination,leaf),signal))!==p.hash)throw Error('已有同名场景文件内容不同，未覆盖。');
          }
        }
      } finally {await rm(stage,{force:true,recursive:true});}
      await register(parts,target);
      return {...preview,parts,target,path:destination};
    } finally {this.locks.delete(id);}
  }
}
