import {build} from 'esbuild';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {zipSync,strToU8} from 'fflate';
const source='scripts/offline-authoring/';
const output='release/VTSuite_阶段细则离线编写包_v6.6';
const read=path=>readFile(path,'utf8');
const bundled=await build({
  entryPoints:[source+'step.tsx'],bundle:true,platform:'browser',target:'es2022',format:'iife',globalName:'OfflineStep',
  define:{'process.env.NODE_ENV':'"production"'},write:false,minify:true,legalComments:'inline',loader:{'.css':'text'},
});
const styles=await Promise.all(['../../vtsuite-monitoring/src/styles','styles','focus-editor','step-config','resource-focus','command-combo','phase-outline',
  'desktop-editor','command-authoring'].map(file=>read('packages/vtsuite-testing-ui/src/'+file+'.css')));
const html=(await read(source+'index.html'))
  .replace('/* STEP_STYLES */',()=>styles.join('\n'))
  .replace('/* STEP_SCRIPT */',()=>bundled.outputFiles[0].text.replace(/<\/script/gi,'<\\/script'));
const entries={'VTSuite_阶段细则编辑器_v6.6.html':html,'使用说明_v6.6.txt':await read(source+'usage.txt')};
await mkdir(output,{recursive:true});
for(const [name,content] of Object.entries(entries))await writeFile(output+'/'+name,content);
await writeFile(output+'.zip',zipSync(Object.fromEntries(Object.entries(entries).map(([k,v])=>[k,strToU8(v)]))));
console.log(output+'.zip');
