import React, { useState } from 'react';
import { Dialog } from './components.js';
import type { StepGroupRange } from './step-groups.js';
import type { RuleGroupAction } from './rule-groups.js';

export type AuthorGroup = StepGroupRange & { up: boolean; down: boolean };
export type GroupAction = RuleGroupAction | {kind:'select'; groupId:string};

export function GroupHeader({ group, collapsed, count, toggle, manage, insert }: {
  group:AuthorGroup; collapsed:boolean; count:number; toggle():void; manage():void; insert:boolean;
}) {
  return <li className="vt-author-group" data-insert-index={group.start} data-insert={insert}
    data-after={collapsed ? group.end + 1 : group.start}
    onContextMenu={e=>{ e.preventDefault(); e.stopPropagation(); manage(); }}>
    <button type="button" aria-expanded={!collapsed} onClick={toggle} title={group.name}>
      <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6">
        <path d="M5.5 3.5 10 8l-4.5 4.5"/>
      </svg>
      <strong>{group.name}</strong><small>{collapsed && count ? '已选 '+count+' / ' : ''}{group.ids.length}</small>
    </button>
    <button type="button" onClick={manage} aria-label="管理分组" title="选中整组、移动、重命名或解散" aria-haspopup="dialog">•••</button>
  </li>;
}

export function AuthorGroupDialog({ rules, groups, current, selection, continuous, apply, close }: {
  rules:boolean; groups:AuthorGroup[]; current?:AuthorGroup; selection:Set<string>; continuous:boolean;
  apply(action:GroupAction):void; close():void;
}) {
  const [name,setName] = useState(current?.name ?? '');
  const [error,setError] = useState('');
  const [target,setTarget] = useState(continuous ? 'new' : '');
  const canRemove = groups.some(g=>g.ids.some(id=>selection.has(id)));
  const editName = current || target==='new';
  const execute = (action:GroupAction) => {
    try { apply(action); close(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const submit = () => {
    if (editName && !name.trim()) return;
    if (editName && groups.some(g=>g.id!==current?.id && g.name===name.trim())) {
      setError('分组名称已存在，请使用其他名称。'); return;
    }
    if (current) execute({kind:'rename',groupId:current.id,name:name.trim()});
    else if (target==='new') execute({kind:'create',name:name.trim()});
    else if (target) execute({kind:'move',groupId:target==='out'?'':target.slice(3)});
  };
  const label = rules ? '过程判读' : '执行步骤';
  return <Dialog title={current ? '管理分组' : label+'分组 · 已选 '+selection.size} className="vt-author-group-dialog" close={close}
    actions={<><button type="button" onClick={close}>取消</button>
      <button type="button" className="vt-test-primary" disabled={editName ? !name.trim() : !target} onClick={submit}>{current?'保存':'确定'}</button></>}>
    {!current && <label>目标分组<select aria-label="目标分组" value={target} onChange={e=>{setTarget(e.target.value);setError('');}}>
      {!continuous && <option value="">请选择分组</option>}
      <option value="new" disabled={!continuous}>新建分组</option>
      {groups.map(g=><option key={g.id} value={'to:'+g.id}>{g.name}（{g.ids.length}）</option>)}
      {canRemove && <option value="out">移出分组</option>}
    </select></label>}
    {editName && <label>分组名称<input aria-label="分组名称" autoFocus placeholder="输入分组名称" value={name}
      onChange={e=>{setName(e.target.value);setError('');}}
      onKeyDown={e=>{if(e.key==='Enter' && !e.nativeEvent.isComposing){e.preventDefault(); submit();}}}/></label>}
    {current && <div className="vt-author-group-actions">
      <button type="button" onClick={()=>execute({kind:'select',groupId:current.id})}>选中整组</button>
      <button type="button" disabled={!current.up} onClick={()=>execute({kind:'shift',groupId:current.id,direction:-1})}>上移整组</button>
      <button type="button" disabled={!current.down} onClick={()=>execute({kind:'shift',groupId:current.id,direction:1})}>下移整组</button>
      <button type="button" onClick={()=>execute({kind:'dissolve',groupId:current.id})}>解散分组</button>
    </div>}
    <div className="vt-test-hint">{current ? '解散分组会保留组内全部'+label+'。'+(rules?'':'移动整组会改变执行顺序。')
      : rules ? '分组仅用于整理规则，保留各自的开始、结束条件和判据。'
      : target.startsWith('to:') ? '不相邻的步骤会移至目标组末尾，执行顺序将改变。'
      : continuous ? '新建分组保留步骤顺序。结束步独立于分组。' : '新建分组需选择连续步骤。可按住 Shift 选择一段步骤。'}</div>
    {error && <div role="alert">{error}</div>}
  </Dialog>;
}
