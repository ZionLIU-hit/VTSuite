import React, { useState } from 'react';
import { Dialog } from './components.js';
import type { Publication, VersionNote } from './model.js';

export function versionTitle(row: Publication, latest: boolean) {
  const date = new Date(row.published_at_utc ?? '');
  const stamp = Number.isNaN(date.getTime()) ? '' : date.toLocaleString('sv-SE', { hour12: false }).slice(0, 16);
  return [latest ? '最新' : '', row.versionNote?.label, '第 ' + row.publication_revision + ' 版', stamp, row.versionNote?.gitRef]
    .filter(Boolean).join(' · ');
}
export function quickVersions(rows: Publication[], selected?: number) {
  return rows.filter((row, index) => !index || row.versionNote?.pinned || row.publication_revision === selected);
}
type Props = { name?: string; error?: string; rows: Publication[]; selected?: number; draft: boolean; published: boolean; busy: boolean;
  remove?(row: Publication): Promise<void>;
  choose(revision?: number): void; save?(row: Publication, note: VersionNote): Promise<void> };

function VersionEntry({ row, latest, busy, choose, save, remove }: Pick<Props, 'busy' | 'choose' | 'save' | 'remove'> & { row: Publication; latest: boolean }) {
  const [edit, setEdit] = useState<VersionNote>();
  const note = row.versionNote ?? { label: '', gitRef: '', pinned: false };
  return <li>
    <div>
      <button type="button" disabled={busy} className="vt-version-open" onClick={() => choose(row.publication_revision)}>
        {versionTitle(row, latest)}
      </button>
      {save && <button type="button" disabled={busy} onClick={() => setEdit(edit ? undefined : note)}>{edit ? '取消' : '备注'}</button>}
      {save && <button type="button" disabled={busy} aria-pressed={note.pinned} onClick={() => void save(row, { ...note, pinned: !note.pinned })}>
        {note.pinned ? '取消常用' : '设为常用'}
      </button>}
      {remove && !latest && <button type="button" disabled={busy} className="vt-version-remove"
        aria-label={'删除第 ' + row.publication_revision + ' 版'} onClick={() => void remove(row)}>删除</button>}
    </div>
    {edit && save && <form onSubmit={event => { event.preventDefault(); void save(row, edit); }}>
      <input aria-label="版本名称" placeholder="版本名称，如联试基线" maxLength={60} disabled={busy}
        value={edit.label} onChange={event => setEdit({ ...edit, label: event.target.value })}/>
      <input aria-label="Git 标识" placeholder="Git 标签或提交号（可选）" maxLength={100} disabled={busy}
        value={edit.gitRef} onChange={event => setEdit({ ...edit, gitRef: event.target.value })}/>
      <button type="submit" disabled={busy}>保存</button>
    </form>}
  </li>;
}
export function VersionPicker({ name, error, rows, selected, draft, published, busy, choose, save, remove }: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState<Publication>();
  const close = () => { setOpen(false); setQuery(''); setPending(undefined); };
  const chooseRow = (value?: number) => { close(); choose(value); };
  const needle = query.trim().toLowerCase();
  return <>
    <select aria-label="查看版本" disabled={busy} value={selected ?? 'draft'}
      title={rows.find(row => row.publication_revision === selected)?.versionNote?.label || '查看版本'}
      onChange={event => {
        const value = event.target.value;
        if (value === 'history') setOpen(true);
        else choose(value === 'draft' ? undefined : Number(value));
      }}>
      {draft && <option value="draft">{published ? '当前预检' : '当前草稿'}</option>}
      {quickVersions(rows, selected).map(row => <option key={row.publication_revision} value={row.publication_revision}>
        {versionTitle(row, row === rows[0])}</option>)}
      <option value="history">版本管理（{rows.length}）…</option>
    </select>
    {open && <Dialog title="版本管理" close={close} className="vt-versions"
      actions={<button type="button" onClick={close}>关闭</button>}>
      <p>快捷列表显示最新版、常用版和当前查看的版本。最新版不可删除。</p>
      {error && <p role="alert" className="vt-test-inline-alert">{error}</p>}
      <input type="search" aria-label="搜索历史版本" placeholder="搜索名称、版本号、日期或 Git 标识" value={query}
        onChange={event => setQuery(event.target.value)}/>
      <ol>{rows.map((row, index) => versionTitle(row, !index).toLowerCase().includes(needle)
        ? <VersionEntry key={row.publication_revision + JSON.stringify(row.versionNote)} latest={!index} row={row}
          choose={chooseRow} save={save} busy={busy} remove={remove ? async row => setPending(row) : undefined}/> : null)}</ol>
      {needle && !rows.some((row, i) => versionTitle(row, !i).toLowerCase().includes(needle)) && <p>没有匹配的历史版本。</p>}
      <small>备注随型号保存。Git 标识仅供追溯，不会自动提交或推送。</small>
    </Dialog>}
    {open && remove && pending && <Dialog title="删除历史版本" close={() => setPending(undefined)}
      actions={<><button type="button" onClick={() => setPending(undefined)}>取消</button>
        <button type="button" disabled={busy} className="vt-version-remove" onClick={() => {
          setPending(undefined);
          void remove(pending);
        }}>确认删除</button></>}>
      <p>确定永久删除{name && '《' + name + '》的'}“{versionTitle(pending, false)}”吗？</p>
      <p>此操作无法撤销。保留运行记录和其他版本，删除后无法按此版本直接重跑。</p>
    </Dialog>}
  </>;
}
