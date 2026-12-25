import React, { useState } from 'react';
import { Dialog, Mark, Status } from './components.js';
import { batchBlock, type TestingController, type TestingState } from './controller.js';
import { bulkLabels, selectSpec, type LibraryAction, type LibrarySelection } from './spec-selection.js';
import type { Publication, Specification } from './model.js';
import type { useSpecMenu } from './spec-menu.js';

type DraftRow = { item: Specification; revision?: number; status: string };
type Props = {
  state: TestingState; controller: TestingController;
  drafts: DraftRow[]; folders: string[]; released: Publication[];
  openMenu: ReturnType<typeof useSpecMenu>['open'];
  highlight(text: string): React.ReactNode;
  create(folder: string): void; queue(folder: string): void; activate(): void;
};
const blank = (): LibrarySelection => ({ ids: new Set(), anchor: '' });

export function SpecGroups({ state, controller, drafts, folders, released, openMenu, highlight, create, queue, activate }: Props) {
  const [closed, setClosed] = useState(new Set<string>());
  const [selection, setSelection] = useState(blank);
  const [request, setRequest] = useState<{ targets: Specification[]; action?: LibraryAction }>();
  const [dest, setDest] = useState('');
  // Leave the empty-state hint directly below the search field.
  if (!drafts.length && !folders.length && !released.length && !request) return null;
  const groups = new Map<string, DraftRow[]>(folders.map(folder => [folder, []]));
  if (drafts.some(row => !row.item.folder)) groups.set('', []);
  for (const row of drafts) groups.get(row.item.folder ?? '')?.push(row);
  const shown = Array.from(groups).flatMap(([key, rows]) => closed.has(key) ? [] : rows.map(row => row.item));
  const selected = shown.filter(row => selection.ids.has(row.specification_id));
  const disabled = state.busy || !!state.pendingNavigation;
  const ask = (action?: LibraryAction) => {
    setDest(selected[0]?.folder ?? '');
    setRequest({ targets: selected, action });
  };
  function toggle(folder: string) {
    setClosed(prev => {
      const next = new Set(prev);
      if (!next.delete(folder)) next.add(folder);
      return next;
    });
    const hidden = new Set(groups.get(folder)?.map(({item}) => item.specification_id));
    setSelection(prev => ({ ids: new Set([...prev.ids].filter(id => !hidden.has(id))),
      anchor: hidden.has(prev.anchor) ? '' : prev.anchor }));
  }
  const pick = (event: React.MouseEvent, id: string) => {
    if (!(event.ctrlKey || event.metaKey || event.shiftKey)) { setSelection(blank()); return false; }
    event.preventDefault();
    event.stopPropagation();
    const anchor = selection.anchor || state.draft?.specification_id || '';
    setSelection(selectSpec(shown.map(row => row.specification_id), { ...selection, anchor }, id, event));
    return true;
  };
  const renderRow = ({item, revision, status}: DraftRow) => {
    const id = item.specification_id;
    const marked = selection.ids.has(id);
    return <button key={id} type="button" className="vt-test-explorer-item" aria-pressed={marked}
      aria-current={state.draft?.specification_id === id ? 'true' : undefined} disabled={disabled}
      title={(item.folder || '未分类') + ' / ' + item.name}
      onContextMenu={e => {
        if (marked && selected.length > 1) { e.preventDefault(); e.stopPropagation(); ask(); }
        else { if (!marked) setSelection(blank()); openMenu(e, item); }
      }}
      onClick={e => {
        if (pick(e, id)) return;
        controller.open(id, status === 'DRAFT' ? 'author' : 'review'); activate();
      }}>
      <Mark/><span><strong>{highlight(item.name || '未命名细则')}</strong>
        <small>{revision && highlight((status === 'APPROVED' ? '第 ' : '上次发布第 ') + revision + ' 版 ')}<Status value={status} highlight={highlight}/></small>
      </span>
    </button>;
  };
  const actions = (['move','duplicate','delete'] as const).map(action =>
    <button key={action} type="button" disabled={disabled} onClick={() => ask(action)}>{bulkLabels[action]}</button>);
  const reason = request?.action && batchBlock(state, request.targets, request.action);
  const releaseKey = '/';
  const heading = (key: string, title: string, count: number) =>
    <button type="button" className="vt-spec-toggle" onClick={() => toggle(key)} aria-expanded={!closed.has(key)}>
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="m4 2 4 4-4 4" stroke="currentColor" fill="none" strokeWidth="1.6"/></svg>
      <span>{highlight(title)}</span><small>{count}</small>
    </button>;
  return <div className="vt-spec-groups" role="group" aria-label="细则列表" tabIndex={0}
    onKeyDown={e => { if (e.key === 'Escape' && !request) setSelection(blank()); }}>
    {!!selected.length && <div className="vt-spec-actions" role="toolbar" aria-label="已选细则操作">
      <strong>已选 {selected.length}</strong>{actions}
      <button type="button" aria-label="取消选择" onClick={() => setSelection(blank())}>×</button>
    </div>}
    {Array.from(groups, ([folder, rows]) => {
      const title = folder || '未分类';
      const empty = folder && !state.listed.some(d => d.folder === folder) && !state.folders.some(f => f.startsWith(folder + '/'));
      return <section key={folder} aria-label={title} className={folder ? 'vt-spec-folder' : 'vt-spec-root'}>
        <div className="vt-spec-heading">
          {heading(folder,title,rows.length)}
          {folder && <>
            <button type="button" className="vt-test-icon" title={'在「' + folder + '」中新建细则'} disabled={disabled} onClick={() => create(folder)}>＋</button>
            {!!rows.length && <button type="button" className="vt-test-icon" title={'将「' + folder + '」下已发布细则整组加入队列'} disabled={disabled} onClick={() => queue(folder)}>▶</button>}
            {empty && <button type="button" className="vt-test-icon" title={'删除空分类「' + folder + '」'} disabled={disabled} onClick={() => void controller.removeFolder(folder)}>×</button>}
          </>}
        </div>
        {!closed.has(folder) && <div className="vt-spec-children">
          {rows.length ? rows.map(renderRow) : <small className="vt-test-explorer-empty">{empty ? '暂无细则' : '无匹配细则'}</small>}
        </div>}
      </section>;
    })}
    {released.length > 0 && <section aria-label="仅发布版本" className="vt-spec-root">
      <div className="vt-spec-heading">{heading(releaseKey,'仅发布版本',released.length)}</div>
      {!closed.has(releaseKey) && released.map(item => <button key={item.specification_id} className="vt-test-explorer-item"
        aria-current={!state.draft && state.publication?.specification_id === item.specification_id ? 'true' : undefined}
        onContextMenu={event => openMenu(event, 'released', item)}
        disabled={disabled} onClick={e => {
          if (e.ctrlKey || e.shiftKey || e.metaKey) return;
          setSelection(blank()); controller.openReleased(item.specification_id); activate();
        }}>
        <Mark/><span><strong>{highlight(String(item.name || '未命名细则'))}</strong><small>{highlight('第 ' + item.publication_revision + ' 版 ')}<Status value="APPROVED" highlight={highlight}/></small></span>
      </button>)}
    </section>}
    {request && <Dialog title={(request.action ? bulkLabels[request.action] : '操作已选') + ' ' + request.targets.length + ' 份细则'}
      close={() => setRequest(undefined)} actions={<>
        <button disabled={state.busy} onClick={() => setRequest(undefined)}>取消</button>
        <span className="vt-test-spacer"/>
        {request.action ? <button className={request.action === 'delete' ? 'vt-test-danger' : 'vt-test-primary'}
          disabled={disabled || !!reason} onClick={() => {
            setRequest(undefined); setSelection(blank());
            void controller.batchSpecs(request.targets, request.action!, dest);
          }}>确认{bulkLabels[request.action]}</button> : actions}
      </>}>
      <ul className="vt-spec-confirm">{request.targets.map(d => <li key={d.specification_id}>{d.folder || '未分类'} / {d.name}</li>)}</ul>
      {request.action && request.action !== 'delete' && <label className="vt-test-field"><span>目标分类</span>
        <select value={dest} onChange={e => setDest(e.target.value)}>
          <option value="">未分类（根目录）</option>
          {state.folders.map(f => <option key={f} value={f}>{f}</option>)}
        </select>
      </label>}
      {reason && <p role="alert" className="vt-test-inline-alert">{reason}</p>}
    </Dialog>}
  </div>;
}
