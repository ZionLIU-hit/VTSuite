// Test-build entry only. The standard product build never includes this probe.
import {apply as applyMonitoring} from '../../packages/vtsuite-monitoring/src/client.js';
export {inject} from '../../packages/vtsuite-monitoring/src/client.js';
import type {Context} from '@deepseek-ai/cordis';
export const name='vtsuite-monitoring';
export async function apply(ctx:Context){
 await applyMonitoring(ctx as never);
 const probe=document.createElement('aside');probe.setAttribute('aria-label','QA 显示参数');
 probe.style.cssText='position:fixed;bottom:2px;left:56px;z-index:2147483647;font:10px monospace;color:#111;background:#fff;border:1px solid #777;padding:2px;display:flex;gap:5px;align-items:center';
 const label=document.createElement('output'),hide=document.createElement('button');hide.textContent='隐藏测量标记';hide.style.cssText='font:inherit;padding:0 2px';hide.onclick=()=>{probe.hidden=true;};probe.append(label,hide);document.body.append(probe);
 const update=()=>{const host=window as unknown as {__DSH_HOST_PATHS__?:unknown};label.textContent=`QA DPR=${window.devicePixelRatio} viewport=${window.innerWidth}x${window.innerHeight} bridge=${host.__DSH_HOST_PATHS__?'desktop':'web'}`;};
 update();const timer=setInterval(update,250);window.addEventListener('resize',update);
 ctx.effect(()=>()=>{clearInterval(timer);window.removeEventListener('resize',update);probe.remove();});
}
