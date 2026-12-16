import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { decodeResourceId, sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import type { NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import { builtinNames, extractFormat, formatName, type SavedFormat } from './injection-format.js';

interface Catalog { revision:string; formats:SavedFormat[] }

function normalize(items:SavedFormat[]) {
  const used=new Set(builtinNames.map(n=>n.toLowerCase()));
  return items.map(item=>{
    const name=formatName(item.name);
    if (used.has(name.toLowerCase())) throw Error('注入格式名称已存在。');
    used.add(name.toLowerCase());
    return {name,layout:extractFormat(item.layout)};
  });
}

async function read(file:string,signal:AbortSignal):Promise<Catalog> {
  try {
    const info=await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) throw Error('注入格式文件不可用。');
    const data=JSON.parse(await readFile(file,{signal,encoding:'utf8'}));
    if (!Array.isArray(data?.formats) || typeof data.revision!=='string') throw Error('注入格式文件内容无效。');
    return {revision:data.revision,formats:normalize(data.formats)};
  } catch(e) {
    if ((e as NodeJS.ErrnoException).code==='ENOENT') return {revision:'',formats:[]};
    throw e;
  }
}

export async function injectionFormats(scope:NativeModelScope,args:Record<string,unknown>,signal:AbortSignal) {
  if (scope.actor.kind!=='ui' || !scope.rootPath) throw Error('请先设置当前型号的主目录。');
  const [id,relative]=decodeResourceId(String(args.resourceId ?? ''));
  const source=scope.sources.find(s=>s.id===id && s.modelId===scope.modelId);
  if (!source || (source.type==='file')!==(!relative)) throw Error('当前协议库不属于此型号。');
  const key=createHash('sha256').update(JSON.stringify([scope.modelId,id,relative])).digest('hex');
  let dir=await sourceRoot({type:'directory',absolutePath:scope.rootPath},signal);
  for (const part of ['.vtsuite','injection-formats']) {
    const next=path.join(dir,part);
    await mkdir(next).catch(e=>{if(e.code!=='EEXIST')throw e;});
    dir=await sourceRoot({type:'directory',absolutePath:next},signal);
    if (path.relative(next,dir)) throw Error('注入格式目录不能重定向。');
  }
  const file=path.join(dir,key+'.json');
  if (args.action==='list') return {status:'OK',...await read(file,signal)};
  if (args.action!=='save' || !Array.isArray(args.formats)) throw Error('注入格式操作无效。');
  const formats=normalize(args.formats);
  const release=await lockfile.lock(file,{realpath:false,retries:2});
  const temp=file+'.'+randomUUID()+'.tmp';
  try {
    const prior=await read(file,signal);
    if (args.revision!==prior.revision) throw Error('格式已在其他窗口更新，请重新打开。');
    const revision=randomUUID();
    await writeFile(temp,JSON.stringify({revision,formats}),{signal,flag:'wx'});
    signal.throwIfAborted();
    await rename(temp,file);
    return {status:'OK',revision,formats};
  } finally {
    await unlink(temp).catch(()=>{});
    await release();
  }
}
