// Isolated QA fixture preparation; never shipped in the product.
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
export const name='monitoring-file-fixtures';
export const inject=['vtsuiteLibrary','vtsuiteTelemetry'];
export async function apply(ctx,config){
 const root=path.resolve(config.root),signal=new AbortController().signal;
 const seed=JSON.parse(await readFile(path.join(root,'report.json'),'utf8'));
 if(seed.status!=='READY')throw new Error('Synthetic seed is not ready');
 const catalog=await ctx.vtsuiteLibrary.catalog.load(signal),fixtures=[];
 for(const label of ['A','B']){
  const seeded=seed.models.find(model=>model.name==='合成型号 '+label);
  const model=catalog.models.find(model=>model.id===seeded?.id);
  if(!model||!model.rootPath)throw new Error('Missing synthetic model');
  const source=catalog.sources.find(source=>source.modelId===model.id&&source.type==='directory'&&source.absolutePath===path.join(model.rootPath,'数据'));
  if(!source)throw new Error('Synthetic data source is not registered');
  const result=await ctx.vtsuiteTelemetry.forModel('tm.monitor.get',{modelId:model.id,profileId:'qa-primary'},signal);
  const target=path.join(source.absolutePath,'监视验收 准则.json');
  await mkdir(source.absolutePath,{recursive:true});await writeFile(target,JSON.stringify(result.profile,null,2));
  fixtures.push({model:label,modelId:model.id,path:target});
 }
 await writeFile(path.join(root,'file-fixtures.json'),JSON.stringify({status:'READY',fixtures},null,2));
}
