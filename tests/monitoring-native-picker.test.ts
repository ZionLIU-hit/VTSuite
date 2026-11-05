import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { createServices } from '../packages/vtsuite-library/src/tools/index.js';
import { nativePickerSelection, resolveExpectedSavePath, resolveRegisteredImport, resolveRegisteredSavePath, type ModelResourceSource } from '../packages/vtsuite-monitoring/src/native-picker.js';
import { buildWinFormsOwnerTypeScript, buildWinFormsSaveDialogScript, runWinFormsSaveDialog, winFormsSaveDialogEnvironment } from '../packages/vtsuite-monitoring/src/winforms-save-picker.js';

const abort=()=>new AbortController().signal;

test('monitoring host prefers official Desktop paths and retains the legacy save fallback until real picker acceptance',()=>{
 const source=readFileSync('packages/vtsuite-monitoring/src/index.ts','utf8'),script=readFileSync('packages/vtsuite-monitoring/src/winforms-save-picker.ts','utf8');assert.match(source,/typeof args\.path==='string'/);assert.match(source,/resolveRegisteredImport/);assert.match(source,/resolveRegisteredSavePath/);assert.match(source,/runWinFormsSaveDialog/);assert.match(script,/SaveFileDialog/);
});

test('native picker output distinguishes cancellation from a selected path',()=>{
 assert.equal(nativePickerSelection('  '),null);assert.equal(nativePickerSelection(' C:\\型号 A\\监视 文件.json \r\n'),'C:\\型号 A\\监视 文件.json');
});

test('legacy save fallback owns its modal dialog with the Electron parent HWND and passes paths only through environment',()=>{
 const args={initialDirectory:'C:\\型号 A\\资料',filename:"文件'; Write-Output injected; #.json",ownerPid:19092},script=buildWinFormsSaveDialogScript(),env=winFormsSaveDialogEnvironment(args);
 assert.match(script,/IWin32Window/);assert.match(script,/MainWindowHandle/);assert.match(script,/VTSUITE_PICK_OWNER_PID/);assert.match(script,/fallbackOwner/);assert.doesNotMatch(script,/AssignHandle/);assert.doesNotMatch(script,/型号 A|injected/);assert.equal(env.VTSUITE_PICK_SAVE_DIR,args.initialDirectory);assert.equal(env.VTSUITE_PICK_SAVE_NAME,args.filename);assert.equal(env.VTSUITE_PICK_OWNER_PID,'19092');
});

test('the IWin32Window owner C# type compiles in Windows PowerShell without opening a dialog', { skip: process.platform!=='win32' }, async()=>{
 const ownerType=buildWinFormsOwnerTypeScript();assert.match(ownerType,/-ReferencedAssemblies @\('System\.Windows\.Forms'\)/);
 const script="Add-Type -AssemblyName System.Windows.Forms\n"+ownerType+"\n[Console]::Write('OWNER_TYPE_COMPILED')";
 const result=await promisify(execFile)('powershell.exe',['-NoProfile','-STA','-Command',script],{windowsHide:true,encoding:'utf8'});
 assert.equal(result.stdout,'OWNER_TYPE_COMPILED');
});

test('a native Save dialog process error is reduced to SAVE_PICKER_FAILED without exposing its command',async()=>{
 const request={initialDirectory:'C:\\型号 A\\数据',filename:'监视.json',ownerPid:19092,signal:new AbortController().signal};
 await assert.rejects(runWinFormsSaveDialog(request,async(script)=>{throw new Error('Command failed: powershell.exe '+script);}),error=>{
  const failure=error as {code?:string;message?:string};return failure.code==='SAVE_PICKER_FAILED'&&!String(failure.message).includes('powershell.exe')&&!String(failure.message).includes('Add-Type');
 });
});

test('an aborted Save dialog preserves its abort error instead of translating it to a picker failure',async()=>{
 const controller=new AbortController(),aborted=Object.assign(new Error('The operation was aborted'),{name:'AbortError'});
 await assert.rejects(runWinFormsSaveDialog({initialDirectory:'C:\\data',filename:'a.json',ownerPid:1,signal:controller.signal},async()=>{controller.abort();throw aborted;}),error=>error===aborted);
});

test('registered import keeps a Unicode file path and rejects files from another model scope',async t=>{
 const temp=await mkdtemp(path.join(os.tmpdir(),'vtsuite-monitor-picker-')),root=path.join(temp,'型号 A folder'),other=path.join(temp,'型号 B folder');await mkdir(root);await mkdir(other);t.after(()=>rm(temp,{recursive:true,force:true}));
 const selected=path.join(root,'监视 准则.json'),outside=path.join(other,'B.json');await writeFile(selected,'{}');await writeFile(outside,'{}');
 const sources:ModelResourceSource[]=[{id:'source-A',modelId:'A',absolutePath:root,type:'directory'}];
 const imported=await resolveRegisteredImport(selected,sources,abort());assert.equal(imported.resourceId.startsWith('vts1.'),true);assert.equal(imported.sourceName,'监视 准则.json');
 await assert.rejects(resolveRegisteredImport(outside,sources,abort()),(error:unknown)=>(error as {code?:string}).code==='REGISTRATION_REQUIRED');
});

test('save selection is limited to the selected registered directory and refuses overwrite',async t=>{
 const temp=await mkdtemp(path.join(os.tmpdir(),'vtsuite-monitor-save-')),root=path.join(temp,'当前型号 数据目录'),other=path.join(temp,'另一个型号');await mkdir(root);await mkdir(other);t.after(()=>rm(temp,{recursive:true,force:true}));
 const sources:ModelResourceSource[]=[{id:'source-A',modelId:'A',absolutePath:root,type:'directory'}],picked=path.join(root,'新 监视文件.json');
 const saved=await resolveRegisteredSavePath({path:picked,sourceId:'source-A',filename:'fallback.json'},sources,abort());assert.equal(saved.sourceId,'source-A');assert.equal(saved.relativePath,'新 监视文件.json');
 const named=await resolveRegisteredSavePath({sourceId:'source-A',filename:'另存 文件.json'},sources,abort());assert.equal(named.relativePath,'另存 文件.json');
 await assert.rejects(resolveRegisteredSavePath({path:path.join(other,'escape.json'),sourceId:'source-A'},sources,abort()),(error:unknown)=>(error as {code?:string}).code==='OUTSIDE_REGISTERED_SCOPE');
 await writeFile(picked,'existing');await assert.rejects(resolveRegisteredSavePath({path:picked,sourceId:'source-A'},sources,abort()),(error:unknown)=>(error as {code?:string}).code==='FILE_EXISTS');
 await assert.rejects(resolveRegisteredSavePath({sourceId:'source-B',filename:'B.json'},sources,abort()),(error:unknown)=>(error as {code?:string}).code==='MODEL_LIBRARY_REQUIRED');
});

test('save confirmation rejects a moved source root that reuses the same sourceId and relative path',async t=>{
 const temp=await mkdtemp(path.join(os.tmpdir(),'vtsuite-monitor-source-update-')),oldRoot=path.join(temp,'old registered directory'),newRoot=path.join(temp,'new registered directory');await mkdir(oldRoot);await mkdir(newRoot);t.after(()=>rm(temp,{recursive:true,force:true}));
 const original:ModelResourceSource={id:'stable-source-id',modelId:'A',absolutePath:oldRoot,type:'directory'},picked=await resolveRegisteredSavePath({sourceId:original.id,filename:'monitor.json'},[original],abort());assert.equal(picked.path,path.join(oldRoot,'monitor.json'));
 const migrated={...original,absolutePath:newRoot};await assert.rejects(resolveExpectedSavePath({sourceId:original.id,relativePath:picked.relativePath,expectedPath:picked.path},[migrated],abort()),(error:unknown)=>(error as {code?:string}).code==='RESOURCE_CHANGED');
});

test('CatalogService.source_update keeps sourceId while changing the absolute root and invalidates a picked save path',async t=>{
 const temp=await mkdtemp(path.join(os.tmpdir(),'vtsuite-monitor-source-update-api-')),firstRoot=path.join(temp,'first data root'),secondRoot=path.join(temp,'second data root');await mkdir(firstRoot);await mkdir(secondRoot);t.after(()=>rm(temp,{recursive:true,force:true}));
 const services=createServices({catalogPath:path.join(temp,'catalog.json')}),model=await services.catalog.create({name:'Synthetic A',code:'A'},abort()),source=await services.catalog.register({modelId:model.id,path:firstRoot},abort());
 const picked=await resolveRegisteredSavePath({sourceId:source.id,filename:'监视 事件.jsonl'},[source],abort());await services.catalog.updateSource({sourceId:source.id,path:secondRoot},abort());
 const afterUpdate=await services.catalog.load(abort()),updated=afterUpdate.sources.find(value=>value.id===source.id)!;assert.equal(updated.id,source.id);assert.equal(updated.absolutePath,secondRoot);
 await assert.rejects(resolveExpectedSavePath({sourceId:source.id,relativePath:picked.relativePath,expectedPath:picked.path},afterUpdate.sources,abort()),(error:unknown)=>(error as {code?:string}).code==='RESOURCE_CHANGED');
});
