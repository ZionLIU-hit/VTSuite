import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { modes, ungroupedId, type Json } from './model.js';

type Action = (action: string, arg?: string) => void;
type Point = {x: number; y: number; blank: boolean};
type TreeProps = {
  editor: Json;
  select: (state: Json) => void;
  action: Action;
  rename: () => void;
};

export function RuleTree({editor,select,action,rename}: TreeProps) {
  const {profile, selected, selection=[]} = editor;
  const groups: Json[] = profile.groups;
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [menu, setMenu] = useState<Point>();
  const tree = useRef<HTMLElement>(null);
  const group = groups.find(g=>g.group_id===selected || g.rules.some((r:Json)=>r.rule_id===selected));
  const rule = group?.rules.find((r:Json)=>r.rule_id===selected);
  const visibleOrder = () => groups.flatMap(g=>collapsed.includes(g.group_id) ? [] : g.rules.map((r:Json)=>r.rule_id));
  const pick = (id: string, event: React.MouseEvent) => {
    const before: string[] = selection.length ? selection : rule ? [selected] : [];
    if (event.shiftKey && rule) {
      const order = visibleOrder(), a = order.indexOf(selected), b = order.indexOf(id);
      if (a >= 0 && b >= 0) return select({selected:id,selection:order.slice(Math.min(a,b), Math.max(a,b)+1)});
    }
    if (event.ctrlKey || event.metaKey) {
      const next = before.includes(id) ? before.filter(i=>i!==id) : [...before,id];
      return select({selected:next.includes(id)?id:next.at(-1),selection:next});
    }
    select({selected:id,selection:[id]});
  };
  const context = (event:React.MouseEvent, id?:string) => {
    event.preventDefault();
    event.stopPropagation();
    if (id) select({selected:id,selection:selection.includes(id)?selection:[id]});
    setMenu({x:event.clientX,y:event.clientY,blank:!id});
  };
  // A moved or newly inserted rule must remain visible even in a previously folded group.
  useEffect(()=>{
    if (rule) setCollapsed(old=>old.includes(group!.group_id)?old.filter(id=>id!==group!.group_id):old);
  },[selected,group?.group_id]);
  useEffect(()=>{
    const row=tree.current?.querySelector<HTMLElement>('[aria-current=true]');
    if(row) row.scrollIntoView({block:'nearest'});
  },[selected,group?.group_id,collapsed,group?.rules.indexOf(rule),groups.indexOf(group!)]);
  return <>
    <nav ref={tree} className="vtsm-rule-tree" aria-label="监视规则树" onContextMenu={event=>context(event)}>
      <strong>规则</strong>
      {groups.map(g=>{
        const id=g.group_id, expanded=!collapsed.includes(id), name=g.name || '未命名分组';
        const selectGroup=()=>select({selected:id,selection:[]});
        const toggle=()=>{
          if(expanded && (group===g || g.rules.some((r:Json)=>selection.includes(r.rule_id)))) selectGroup();
          setCollapsed(old=>expanded?[...old,id]:old.filter(k=>k!==id));
        };
        return <section key={id}>
          <div className="vtsm-group-row" onContextMenu={event=>context(event,id)}>
            <button aria-expanded={expanded} aria-label={(expanded?'收起':'展开')+name} onClick={toggle}>{expanded?'▾':'▸'}</button>
            <button aria-current={selected===id} title={name} className={selected===id?'selected':''} onClick={selectGroup} onDoubleClick={toggle}>
              <span>{name}</span><small>{g.rules.length}</small>
            </button>
          </div>
          {expanded && <div className="vtsm-group-members">{g.rules.map((r:Json)=>
            <button key={r.rule_id} title={r.name} aria-current={selected===r.rule_id}
              className={'rule '+(selected===r.rule_id||selection.includes(r.rule_id)?'selected':'')}
              onClick={event=>pick(r.rule_id,event)} onContextMenu={event=>context(event,r.rule_id)}>
              {r.enabled?'':'○ '}{r.name}
            </button>)}</div>}
        </section>;
      })}
    </nav>
    {menu && <TreeMenu point={menu} close={()=>setMenu(undefined)}
      run={(name,arg)=>{setMenu(undefined); if(name==='rename')rename();else action(name,arg);}}
      groups={groups} group={menu.blank?undefined:group} rule={menu.blank?undefined:rule}
      ids={selection.length?selection:[selected]}/>}
  </>;
}

type MenuProps = {point:Point; close:()=>void; run:Action; groups:Json[]; group?:Json; rule?:Json; ids:string[]};
function TreeMenu({point,close,run,groups,group,rule,ids}: MenuProps) {
  const root=useRef<HTMLDivElement>(null), sub=useRef<HTMLDivElement>(null);
  const [branch,setBranch]=useState<{name:string;label:string;anchor:HTMLButtonElement;items:string[][]}>();
  const list:Json[]=rule?group!.rules:groups, index=list.indexOf((rule??group)!);
  const sources=groups.filter(g=>g.rules.some((r:Json)=>ids.includes(r.rule_id)));
  const current=sources.length===1?sources[0].group_id:undefined;
  const destinations=[[ungroupedId,'未分组'],...groups.filter(g=>g.group_id!==ungroupedId).map(g=>[g.group_id,g.name||'未命名分组'])];
  const kind=rule?'规则':'分组';
  useLayoutEffect(()=>{
    const position=()=>{
      const el=root.current!;
      const place=(value:number,limit:number)=>Math.max(6,Math.min(value,limit-6))+'px';
      el.style.left=place(point.x,window.innerWidth-el.offsetWidth);
      el.style.top=place(point.y,window.innerHeight-el.offsetHeight);
      if(sub.current && branch) {
        const child=sub.current, box=el.getBoundingClientRect();
        const x=box.right+child.offsetWidth+6<=window.innerWidth?box.right-1:box.left-child.offsetWidth+1;
        child.style.left=place(x,window.innerWidth-child.offsetWidth);
        child.style.top=place(branch.anchor.getBoundingClientRect().top-5,window.innerHeight-child.offsetHeight);
      }
    };
    position();
    window.addEventListener('resize',position);
    return ()=>window.removeEventListener('resize',position);
  },[point,branch]);
  useEffect(()=>{
    const outside=(e:Event)=>{if(!root.current?.contains(e.target as Node))close();};
    const key=(e:KeyboardEvent)=>{
      if(e.key!=='Escape' && !(e.key==='ArrowLeft' && branch))return;
      e.preventDefault();
      if(branch) {branch.anchor.focus();setBranch(undefined);} else close();
    };
    window.addEventListener('pointerdown',outside,true);
    window.addEventListener('focusin',outside,true);
    window.addEventListener('keydown',key,true);
    return ()=>{
      window.removeEventListener('pointerdown',outside,true);
      window.removeEventListener('focusin',outside,true);
      window.removeEventListener('keydown',key,true);
    };
  },[branch,close]);
  const item=(name:string,label:string,disabled=false)=>
    <button role="menuitem" disabled={disabled} className={name==='delete'?'is-danger':''}
      onMouseEnter={()=>setBranch(undefined)} onClick={()=>run(name)}>{label}</button>;
  const submenu=(name:string,label:string,items:string[][])=>{
    const open=(anchor:HTMLButtonElement)=>setBranch({name,label,anchor,items});
    return <button role="menuitem" aria-haspopup="menu" aria-expanded={branch?.name===name}
      onMouseEnter={e=>open(e.currentTarget)} onClick={e=>open(e.currentTarget)}
      onKeyDown={e=>{if(e.key==='ArrowRight'){e.preventDefault();open(e.currentTarget);requestAnimationFrame(()=>sub.current?.querySelector<HTMLButtonElement>('button:enabled')?.focus());}}}>
      {label}<span aria-hidden="true">›</span>
    </button>;
  };
  return <div className="vtsm-context vtsm-editor-menu" ref={root} role="menu" aria-label={group?kind+'操作':'新增'}
    onScroll={()=>setBranch(undefined)} onContextMenu={e=>e.preventDefault()}>
    {point.blank?item('ungroupedRule','新增规则'):item('rule','新增规则')}
    {!rule && item('group','新增分组')}
    {group && <>
      {!rule && group.group_id!==ungroupedId && item('rename','重命名分组')}
      {(rule || group.group_id!==ungroupedId) && item('copy','复制'+kind)}
      <hr/>
      {item('up','上移',index===0)}
      {item('down','下移',index===list.length-1)}
      {rule && <>
        {submenu('move','移动分组',destinations)}
        <hr/>
        {submenu('mode','批量设置判读模式',modes)}
        {submenu('interval','批量设置判读区间',[['FULL','全程'],['CONDITION','条件期间'],['COPY_FIRST','使用第一条规则的区间']])}
        {item('merge','合并规则',ids.length<2)}
      </>}
      <hr/>
      {item('delete','删除'+kind)}
    </>}
    {branch && <div className="vtsm-context vtsm-editor-menu" role="menu" ref={sub} aria-label={branch.label}>
      {branch.items.map(([value,label])=>{
        const here=branch.name==='move' && value===current;
        return <button key={value} role="menuitem" title={label} disabled={here}
          onClick={()=>run(branch.name,value)}>{here?'✓ ':''}{label}</button>;
      })}
    </div>}
  </div>;
}
