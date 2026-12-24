import {availableGroupName, newId, normalizeStepGroups, type Step, type StepGroup} from './model.js';
import {dropSteps, duplicateSteps, moveRows, singleStep, type StepSelection} from './step-selection.js';

export type StepGroupRange = StepGroup & {start:number; end:number; ids:string[]};
type Change = {steps:Step[]; selection:StepSelection};

export function stepGroups(steps:Step[]):StepGroupRange[] {
  const groups:StepGroupRange[]=[];
  normalizeStepGroups(steps).forEach(({step_group:group,step_id},i)=>{
    if (!group) return;
    const last=groups.at(-1);
    if (last?.id===group.id) {
      last.ids.push(step_id);
      last.end=i;
    } else groups.push({...group,start:i,end:i,ids:[step_id]});
  });
  return groups;
}

function select(group?:StepGroupRange):StepSelection {
  if (!group) return singleStep('');
  const active=group.ids[0];
  return {ids:new Set(group.ids),active,anchor:active};
}

export function groupSelection(steps:Step[],id:string) {
  return select(stepGroups(steps).find(g=>g.id===id));
}

function assign(step:Step,group?:StepGroup):Step {
  if (step.step_group?.id===group?.id && step.step_group?.name===group?.name) return step;
  const copy={...step};
  if (group) copy.step_group={id:group.id,name:group.name};
  else delete copy.step_group;
  return copy;
}

export function canGroupSteps(steps:Step[],selection:StepSelection) {
  const start=steps.findIndex(s=>selection.ids.has(s.step_id));
  const end=start+selection.ids.size;
  if (start<0 || end>steps.length) return false;
  for (let i=start;i<end;i++) if (!selection.ids.has(steps[i].step_id)) return false;
  return true;
}

export function createStepGroup(steps:Step[],selection:StepSelection,name:string):Change {
  if (!name.trim() || !canGroupSteps(steps,selection)) return {steps,selection};
  const group={id:newId('step-group'),name:name.trim()};
  const next=steps.map(s=>selection.ids.has(s.step_id)?assign(s,group):s);
  return {steps:normalizeStepGroups(next),selection};
}

function editGroup(steps:Step[],id:string,name?:string):Change {
  const rows=normalizeStepGroups(steps);
  const group=stepGroups(rows).find(g=>g.id===id);
  const selection=select(group);
  if (!group || name === '' || group.name===name) return {steps,selection};
  const value=name ? {id,name} : undefined;
  return {steps:rows.map(s=>s.step_group?.id===id?assign(s,value):s),selection};
}
export const renameStepGroup=(steps:Step[],id:string,name:string)=>editGroup(steps,id,name.trim());
export const dissolveStepGroup=(steps:Step[],id:string)=>editGroup(steps,id);

// Only an explicit move into a non-adjacent group changes execution order.
// Keep the target's original members in place even if some were selected too.
export function moveToStepGroup(steps:Step[],selection:StepSelection,id:string):Change {
  const rows=normalizeStepGroups(steps);
  const target=id ? stepGroups(rows).find(g=>g.id===id) : undefined;
  if (id && !target) return {steps,selection};
  const moving=rows.filter(s=>selection.ids.has(s.step_id) && s.step_group?.id !== target?.id);
  if (!moving.length) return {steps,selection};
  if (!target || canGroupSteps(rows,{...selection,ids:new Set([...target.ids,...selection.ids])})) {
    const next=rows.map(s=>selection.ids.has(s.step_id)?assign(s,target):s);
    return {steps:normalizeStepGroups(next),selection};
  }
  const keep=(s:Step)=>!selection.ids.has(s.step_id) || s.step_group?.id===target.id;
  return {steps:[...rows.slice(0,target.end+1).filter(keep),...moving.map(s=>assign(s,target)),
    ...rows.slice(target.end+1).filter(keep)],selection};
}

// Fully selected groups travel as blocks. A partial selection belongs to the
// destination only when dropped inside it or still touching its original group.
function moved(rows:Step[],selection:StepSelection,whole:Set<string>):Change {
  const next=rows.slice();
  for (let start=0;start<rows.length;) {
    const partial=(s:Step)=>selection.ids.has(s.step_id) && !whole.has(s.step_group?.id ?? '');
    if (!partial(rows[start])) { start++; continue; }
    let end=start+1;
    while (end<rows.length && partial(rows[end])) end++;
    const left=rows[start-1]?.step_group, right=rows[end]?.step_group;
    for (let i=start;i<end;i++) {
      const origin=rows[i].step_group;
      const target=left && left.id===right?.id ? left :
        origin && (origin.id===left?.id || origin.id===right?.id) ? origin : undefined;
      next[i]=assign(rows[i],target);
    }
    start=end;
  }
  return {steps:normalizeStepGroups(next),selection};
}

function selectedGroups(steps:Step[],selection:StepSelection) {
  return new Set(stepGroups(steps).filter(g=>g.ids.every(id=>selection.ids.has(id))).map(g=>g.id));
}

export function duplicateGroupedSteps(steps:Step[],selection:StepSelection):Change {
  const rows=normalizeStepGroups(steps);
  // Retain the existing deep copy, internal jump remapping and T0 rules.
  const copy=duplicateSteps(rows,selection);
  if (copy.steps===rows) return {steps,selection};
  const whole=selectedGroups(rows,selection);
  const copies=new Map<string,StepGroup>();
  const names=new Set(rows.map(s=>s.step_group?.name ?? ''));
  for (const s of copy.steps) {
    const group=s.step_group;
    if (!copy.selection.ids.has(s.step_id) || !group || !whole.has(group.id)) continue;
    if (!copies.has(group.id)) copies.set(group.id,{id:newId('step-group'),name:availableGroupName(group.name+' 副本',names)});
    s.step_group={...copies.get(group.id)!};
  }
  return moved(copy.steps,copy.selection,new Set([...copies.values()].map(g=>g.id)));
}

export function dropGroupedSteps(steps:Step[],selection:StepSelection,at:number):Change {
  const rows=normalizeStepGroups(steps);
  const next=dropSteps(rows,selection,at);
  return next.steps===rows ? {steps,selection} : moved(next.steps,selection,selectedGroups(rows,selection));
}

export function moveGroupedSteps(steps:Step[],selection:StepSelection,direction:-1|1):Change {
  const rows=normalizeStepGroups(steps);
  const blocks:Step[][]=[];
  const whole=new Set<string>();
  const ranges=new Map(stepGroups(rows).map(g=>[g.start,g]));
  for (let i=0;i<rows.length;i++) {
    const group=ranges.get(i);
    if (group) {
      const count=group.ids.filter(id=>selection.ids.has(id)).length;
      if (!count || count===group.ids.length) {
        if (count) whole.add(group.id);
        blocks.push(rows.slice(i,group.end+1));
        i=group.end;
        continue;
      }
    }
    blocks.push([rows[i]]);
  }
  const next=moveRows(blocks,selection,direction,block=>block[0].step_id);
  return next===blocks ? {steps,selection} : moved(next.flat(),selection,whole);
}

export function moveStepGroup(steps:Step[],id:string,direction:-1|1) {
  return moveGroupedSteps(steps,groupSelection(steps,id),direction);
}
