import { TelemetrySearch } from '../../vtsuite-library-ui/src/telemetry-search.js';
import { eventStatus } from '../../vtsuite-events/src/presentation.js';
import { retainedPanel, usePanelVisible } from '../../vtsuite-library-ui/src/retained-panel.js';
import { ownedPanel } from '../../vtsuite-library-ui/src/panel-ownership.js';
import selectionStyles from '../../vtsuite-telemetry-ui/src/selection-basket.css';
import { FloatingMessage, FloatingMessages } from '../../vtsuite-library-ui/src/floating-messages.js';
import { WorkbenchHeader } from '../../vtsuite-library-ui/src/workbench-header.js';
import { FeatureMark } from '../../vtsuite-library-ui/src/icons.js';
import { shouldMountPlugin } from '../../vtsuite-library-ui/src/standalone-window.js';
import { TemplateInsert } from './template-insert.js';
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { Context } from '@deepseek-ai/cordis';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type {} from '@deepseek-ai/dsh-api-remotes/client';
import type {} from '../../vtsuite-library-ui/src/workbench.js';
import { readMonitorReport, MonitorCompletions } from './report-items.js';
import { monitoringRemote } from './remote.js';
import { MonitorController, type MonitorState } from './controller.js';
import { copy, independent, persistableProfile, modes, criteriaSummary, intervalSummary, type Json } from './model.js';
import { criterionView, WithId } from './criterion-view.js';
import { Modal, Choice, ProfileEditor, DialogErrorContext, type Picker } from './editor.js';
import workbenchStyles from '../../vtsuite-library-ui/src/vt-workbench.css';
import styles from './styles.css';

const PANEL = 'vtsuite-monitoring' as MainPanelId;
export const inject = ['slots', 'layout', 'remote', 'vtsuiteWorkbench'];

const FolderSvg = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
    <path d="M1.5 3.5h4.2l1.4 1.5h7.4v7.5h-13z"/>
  </svg>
);

const FolderPlusSvg = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M1.5 3.5h4.2l1.4 1.5h7.4v7.5h-13z"/>
    <path d="M8 6.9v3.6M6.2 8.7h3.6"/>
  </svg>
);

const EmptyDocSvg = () => (
  <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="4" y="3" width="16" height="18" rx="2"/>
    <path d="M8 9h8M8 13h8M8 17h5"/>
  </svg>
);

type MenuState = {
  x: number;
  y: number;
  kind: 'profile' | 'profile-blank' | 'folder' | 'template' | 'template-blank';
  profile?: Json;
  template?: Json;
  folder?: string;
};

export async function apply(root: Context) {
  if (!shouldMountPlugin(PANEL)) return;
  await root.remote.$mount(monitoringRemote);
  root.inject(['remote.vtsuiteMonitoring', 'vtsuiteWorkbench'], mount);
}

function mount(ctx: Context) {
  const remote = ctx.remote as unknown as {
    vtsuiteMonitoring: { request(op: string, args: Json): Promise<{ ok: boolean; value?: Json; error?: { message: string } }> };
  };
  const completions = new MonitorCompletions((modelId, profileId, sessionId) => {
    if (w.report?.policy() === 'auto' && c.getSnapshot().modelId === modelId) {
      void openReport(profileId, sessionId, true);
    }
  });
  const c: MonitorController = new MonitorController(
    async (op, args) => {
      const r = await remote.vtsuiteMonitoring.request(op, args);
      if (!r.ok) throw new Error(r.error?.message ?? '状态监视连接失败');
      return r.value!;
    },
    (modelId, runtime) => completions.observe(modelId, runtime),
  );
  const w = ctx.vtsuiteWorkbench;
  const library = w.library;
  const links = w.links ?? w;

  const openReport = (profileId: string, sessionId: string, automatic = false) => {
    const modelId = c.getSnapshot().modelId;
    return c.run('读取监视报告', async () => {
      const run = await readMonitorReport(c, modelId, profileId, sessionId);
      if (c.getSnapshot().modelId !== modelId) return;
      if (!w.report) throw new Error('请启用测试插件后查看报告。');
      if (!automatic && c.getSnapshot().dialog?.kind === 'history') c.patch({ dialog: undefined });
      w.report.open([run], automatic);
    });
  };

  const picker: Picker = {
    get remote() { return links.telemetrySelection?.remote; },
    definitions: () => links.telemetrySelection?.definitions() ?? [],
    browse: (max, ids, done, title) => {
      const modelId = library.getSnapshot().selectedId;
      const selector = links.telemetrySelection;
      if (!selector || (!selector.remote && !selector.definitions(modelId).length)) {
        c.patch({ browsing: false, error: '请先在遥测显示中加载协议。' });
        return;
      }
      let ended = false;
      const finish = (rows: Json[] | null, restore = true) => {
        if (ended) return;
        ended = true;
        done(rows);
        if (restore && library.getSnapshot().selectedId === modelId) ctx.layout.selectPanel(PANEL);
      };
      const error = selector.browse({
        max, ids, title: title ?? '选择监视遥测', allowEmpty: !title,
        completed: finish, cancelled: restore => finish(null, restore),
      });
      if (error) { finish(null, false); c.patch({ error }, modelId); }
    },
  };

  ctx.effect(() => {
    const style = document.createElement('style');
    style.textContent = workbenchStyles + '\n' + styles + '\n' + selectionStyles;
    document.head.append(style);
    const guard = () => {
      if (!library.isPanelOwner(PANEL)) return;
      const { editor, composer, browsing, busy } = c.getSnapshot();
      if (editor?.dirty || editor?.criterion || editor?.boundary || composer || browsing) return '请先保存或取消监视准则编辑。';
      if (busy && busy !== '读取监视准则') return '请等待监视操作完成。';
    };
    const unregister = library.registerPanelGuard(PANEL, guard);
    let lastDirectoryRevision = library.getSnapshot().directoryRevision;
    const sync = () => {
      if (library.isPanelOwner(PANEL)) {
        const snapshot = library.getSnapshot();
        const switched = snapshot.selectedId !== c.getSnapshot().modelId;
        c.selectModel(snapshot.selectedId);
        if (snapshot.directoryRevision !== lastDirectoryRevision) {
          lastDirectoryRevision = snapshot.directoryRevision;
          if (snapshot.selectedId && !switched) void c.refresh();
        }
      } else if (!library.windows.config && c.getSnapshot().modelId) {
        c.releaseWindow();
      }
    };
    const off = library.subscribe(sync);
    sync();
    let hiddenTicks = 0;
    const timer = setInterval(() => {
      if (!library.isPanelOwner(PANEL)) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        hiddenTicks = (hiddenTicks + 1) % 5;
        if (hiddenTicks !== 0) return;
      } else {
        hiddenTicks = 0;
      }
      void c.poll();
    }, 600);
    const background = setInterval(() => {
      if (library.isPanelOwner(PANEL)) void completions.checkBackground(c);
    }, 3000);
    w.monitoring = {
      add: definitions => { c.compose(definitions, '遥测显示'); ctx.layout.selectPanel(PANEL); },
      observe: (modelId, runtime) => completions.observe(modelId, runtime),
    };
    const unload = (event: BeforeUnloadEvent) => { if (guard()) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', unload);
    return () => {
      clearInterval(timer);
      clearInterval(background);
      off();
      unregister();
      style.remove();
      delete w.monitoring;
      window.removeEventListener('beforeunload', unload);
    };
  });

  function Explorer() {
    const s = useSyncExternalStore(c.subscribe, c.getSnapshot);
    const tab = s.view === 'templates' ? 'templates' : 'profiles';
    const [query, setQuery] = useState('');
    const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
    const [menu, setMenu] = useState<MenuState>();
    const menuRef = useRef<HTMLDivElement>(null);

    useEffect(() => { setMenu(undefined); }, [tab, s.modelId]);
    useEffect(() => {
      if (!menu) return;
      const close = (e: PointerEvent) => {
        if (e.target instanceof Node && menuRef.current?.contains(e.target)) return;
        setMenu(undefined);
      };
      const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(undefined); };
      window.addEventListener('pointerdown', close, true);
      window.addEventListener('keydown', onKey);
      return () => {
        window.removeEventListener('pointerdown', close, true);
        window.removeEventListener('keydown', onKey);
      };
    }, [menu]);

    const openMenu = (next: MenuState, e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const x = Math.max(8, Math.min(e.clientX, window.innerWidth - 190));
      const y = Math.max(8, Math.min(e.clientY, window.innerHeight - 210));
      setMenu({ ...next, x, y });
    };

    const toggleFolder = (name: string) => {
      setCollapsed(prev => {
        const next = new Set(prev);
        if (next.has(name)) next.delete(name); else next.add(name);
        return next;
      });
    };

    const q = query.trim().toLowerCase();
    const profiles = s.profiles.filter(p => !q || String(p.name ?? '').toLowerCase().includes(q));
    const templates = s.templates.filter(t => !q || [t.name, t.folder, t.description].some(v => String(v ?? '').toLowerCase().includes(q)));
    const allFolderNames = [...new Set([
      ...s.folders,
      ...s.templates.map(t => String(t.folder ?? '').trim()).filter(Boolean),
    ])].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    const visibleFolders = q
      ? allFolderNames.filter(f => f.toLowerCase().includes(q) || templates.some(t => String(t.folder ?? '').trim() === f))
      : allFolderNames;
    const rootTemplates = templates.filter(t => !String(t.folder ?? '').trim());

    return <div className="vtsm-shell vtsm-explorer">
      <nav className="vtsm-sidebar" aria-label="判读资源管理器">
        <div className="vtsm-nav-tabs" role="tablist" aria-label="判读分类">
          <button type="button" role="tab" aria-selected={tab === 'profiles'} onClick={() => c.patch({ view: 'overview' })}>
            准则库 <small>{s.profiles.length}</small>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'templates'} onClick={() => c.patch({ view: 'templates' })}>
            模板 <small>{s.templates.length}</small>
          </button>
        </div>

        <div className="vtsm-nav-search-row">
          <input className="vtsm-nav-search" type="search"
            aria-label={tab === 'profiles' ? '搜索准则' : '搜索模板'}
            placeholder={tab === 'profiles' ? '搜索准则…' : '搜索模板或分类…'}
            value={query} onChange={e => setQuery(e.target.value)}/>
          {tab === 'profiles' ? (
            <button type="button" className="vtsm-nav-icon-btn" title="新建准则" aria-label="新建准则"
              disabled={!s.modelId} onClick={() => c.open()}>＋</button>
          ) : <>
            <button type="button" className="vtsm-nav-icon-btn" title="新建模板" aria-label="新建模板"
              disabled={!s.modelId} onClick={() => c.openNewTemplate('')}>＋</button>
            <button type="button" className="vtsm-nav-icon-btn" title="新建分类" aria-label="新建分类"
              disabled={!s.modelId} onClick={() => c.patch({ dialog: { kind: 'template-folder', action: 'add', name: '' } })}>
              <FolderPlusSvg/>
            </button>
          </>}
        </div>

        {tab === 'profiles' ? (
          <div className="vtsm-nav-list" onContextMenu={e => openMenu({ kind: 'profile-blank', x: e.clientX, y: e.clientY }, e)}>
            {profiles.length ? profiles.map(p => (
              <button type="button" key={p.profile_id}
                className={'vtsm-nav-item' + (s.selected === p.profile_id ? ' selected' : '')}
                onClick={() => c.select(p.profile_id)}
                onDoubleClick={() => c.open(p)}
                onContextMenu={e => openMenu({ kind: 'profile', profile: p, x: e.clientX, y: e.clientY }, e)}>
                <span>{p.name}</span>
              </button>
            )) : <p className="vtsm-nav-empty">{q ? '没有匹配的准则' : '暂无判读准则'}</p>}
          </div>
        ) : (
          <div className="vtsm-nav-list" onContextMenu={e => openMenu({ kind: 'template-blank', x: e.clientX, y: e.clientY }, e)}>
            {visibleFolders.map(folder => {
              const items = templates.filter(t => String(t.folder ?? '').trim() === folder);
              const isOpen = !!q || !collapsed.has(folder);
              return <div className="vtsm-tree-group" key={folder}>
                <button type="button" className="vtsm-tree-folder" aria-expanded={isOpen}
                  onClick={() => toggleFolder(folder)}
                  onContextMenu={e => openMenu({ kind: 'folder', folder, x: e.clientX, y: e.clientY }, e)}>
                  <span className="vtsm-tree-chevron" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                  <span className="vtsm-tree-icon"><FolderSvg/></span>
                  <span className="vtsm-tree-name">{folder}</span>
                  <small>{items.length}</small>
                </button>
                {isOpen && items.length > 0 && (
                  <div className="vtsm-tree-children">
                    {items.map(t => (
                      <button type="button" key={t.templateId}
                        className={'vtsm-nav-item' + (s.selectedTemplate === t.templateId ? ' selected' : '')}
                        onClick={() => c.selectTemplate(t.templateId)}
                        onDoubleClick={() => c.open(t.profile, t)}
                        onContextMenu={e => openMenu({ kind: 'template', template: t, x: e.clientX, y: e.clientY }, e)}>
                        <span>{t.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>;
            })}
            {rootTemplates.map(t => (
              <button type="button" key={t.templateId}
                className={'vtsm-nav-item' + (s.selectedTemplate === t.templateId ? ' selected' : '')}
                onClick={() => c.selectTemplate(t.templateId)}
                onDoubleClick={() => c.open(t.profile, t)}
                onContextMenu={e => openMenu({ kind: 'template', template: t, x: e.clientX, y: e.clientY }, e)}>
                <span>{t.name}</span>
              </button>
            ))}
            {!visibleFolders.length && !rootTemplates.length && (
              <p className="vtsm-nav-empty">{q ? '没有匹配的模板' : '暂无判读模板'}</p>
            )}
          </div>
        )}
      </nav>

      {menu && createPortal(
        <div ref={menuRef} className="vtsm-context" role="menu" style={{ left: menu.x, top: menu.y }}>
          {menu.kind === 'profile' && menu.profile && <>
            <button role="menuitem" onClick={() => { const p = menu.profile!; setMenu(undefined); c.select(p.profile_id); c.open(p); }}>编辑准则</button>
            <button role="menuitem" onClick={() => { const p = menu.profile!; setMenu(undefined); c.patch({ dialog: { kind: 'template-save', name: p.name, folder: s.folders[0] ?? '', profile: copy(p) } }); }}>另存为模板…</button>
            <button role="menuitem" onClick={() => { const p = menu.profile!; setMenu(undefined); c.select(p.profile_id); c.patch({ dialog: { kind: 'export', filename: (p.name ?? 'monitor') + '.json' } }); }}>导出…</button>
            <hr/>
            <button role="menuitem" className="is-danger" onClick={() => { const p = menu.profile!; setMenu(undefined); c.patch({ dialog: { kind: 'remove', profileId: p.profile_id, name: p.name } }); }}>删除准则</button>
          </>}
          {menu.kind === 'profile-blank' && <>
            <button role="menuitem" disabled={!s.modelId} onClick={() => { setMenu(undefined); c.open(); }}>新建准则</button>
            <button role="menuitem" disabled={!s.modelId} onClick={() => { setMenu(undefined); c.patch({ dialog: { kind: 'import' } }); }}>导入准则…</button>
          </>}
          {menu.kind === 'folder' && menu.folder && <>
            <button role="menuitem" onClick={() => { const f = menu.folder!; setMenu(undefined); c.openNewTemplate(f); }}>在此分类新建模板</button>
            <button role="menuitem" onClick={() => { const f = menu.folder!; setMenu(undefined); c.patch({ dialog: { kind: 'template-folder', action: 'rename', name: f, newName: f } }); }}>重命名分类…</button>
            <hr/>
            <button role="menuitem" className="is-danger" onClick={() => { const f = menu.folder!; setMenu(undefined); c.patch({ dialog: { kind: 'template-folder', action: 'remove', name: f } }); }}>删除分类</button>
          </>}
          {menu.kind === 'template' && menu.template && <>
            <button role="menuitem" onClick={() => { const t = menu.template!; setMenu(undefined); c.selectTemplate(t.templateId); c.open(t.profile, t); }}>编辑模板</button>
            <button role="menuitem" onClick={() => { const t = menu.template!; setMenu(undefined); void c.instantiate(t.templateId); }}>基于模板创建准则…</button>
            <button role="menuitem" onClick={() => { const t = menu.template!; setMenu(undefined); c.patch({ dialog: { kind: 'template.export', templateId: t.templateId, filename: (t.name ?? 'template') + '.json' } }); }}>导出…</button>
            <hr/>
            <button role="menuitem" className="is-danger" onClick={() => { const t = menu.template!; setMenu(undefined); c.patch({ dialog: { kind: 'template-remove', template: t } }); }}>删除模板</button>
          </>}
          {menu.kind === 'template-blank' && <>
            <button role="menuitem" disabled={!s.modelId} onClick={() => { setMenu(undefined); c.openNewTemplate(''); }}>新建模板</button>
            <button role="menuitem" disabled={!s.modelId} onClick={() => { setMenu(undefined); c.patch({ dialog: { kind: 'template-folder', action: 'add', name: '' } }); }}>新建分类…</button>
            <button role="menuitem" disabled={!s.modelId} onClick={() => { setMenu(undefined); c.patch({ dialog: { kind: 'template.import' } }); }}>导入模板…</button>
          </>}
        </div>,
        document.body,
      )}
    </div>;
  }

  function Workspace() {
    const visible = usePanelVisible();
    const s = useSyncExternalStore(c.subscribe, c.getSnapshot);
    const shared = useSyncExternalStore(library.subscribe, library.getSnapshot);
    const model = shared.models.find(m => m.id === s.modelId);
    const tab = s.view === 'templates' ? 'templates' : 'profiles';
    const profile = s.profiles.find(p => p.profile_id === s.selected);
    const template = s.templates.find(t => t.templateId === s.selectedTemplate);
    const [ruleId, setRuleId] = useState('');

    useEffect(() => { void c.refresh(); }, [s.modelId]);
    useEffect(() => { setRuleId(''); }, [s.selected, s.selectedTemplate, tab, s.modelId]);

    const activeDoc = tab === 'templates' ? template?.profile : profile;
    const allRules: Json[] = activeDoc?.groups?.flatMap((g: Json) => (g.rules ?? []).map((r: Json) => ({ ...r, group: g.name }))) ?? [];
    const selectedRule = allRules.find((r: Json) => r.rule_id === ruleId);
    const definitions = picker.definitions();

    const openDocEditor = (selectedRuleId?: string) => {
      if (tab === 'templates' && template) {
        c.open(template.profile, template);
      } else if (profile) {
        c.open(profile);
      } else {
        return;
      }
      if (selectedRuleId) c.edit({ selected: selectedRuleId });
    };

    const closeFileMenu = (el: HTMLElement) => {
      const details = el.closest('details');
      if (details) details.open = false;
    };
    const headerActions = <>
      <details className="vtsm-file-menu"
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }}
        onKeyDown={event => { if (event.key === 'Escape') event.currentTarget.open = false; }}>
        <summary>文件 ▾</summary>
        <div role="menu">
          {tab === 'templates' ? <>
            <button type="button" role="menuitem" disabled={!s.modelId} onClick={e => { closeFileMenu(e.currentTarget); c.openNewTemplate(''); }}>新建模板</button>
            <button type="button" role="menuitem" disabled={!s.modelId} onClick={e => { closeFileMenu(e.currentTarget); c.patch({ dialog: { kind: 'template-folder', action: 'add', name: '' } }); }}>新建分类…</button>
            <button type="button" role="menuitem" disabled={!s.modelId} onClick={e => { closeFileMenu(e.currentTarget); c.patch({ dialog: { kind: 'template.import' } }); }}>导入模板…</button>
            <hr/>
            <button type="button" role="menuitem" disabled={!s.modelId} onClick={e => { closeFileMenu(e.currentTarget); c.open(); }}>新建准则</button>
            <button type="button" role="menuitem" disabled={!s.modelId} onClick={e => { closeFileMenu(e.currentTarget); c.patch({ dialog: { kind: 'import' } }); }}>导入准则…</button>
          </> : <>
            <button type="button" role="menuitem" disabled={!s.modelId} onClick={e => { closeFileMenu(e.currentTarget); c.open(); }}>新建准则</button>
            <button type="button" role="menuitem" disabled={!s.modelId} onClick={e => { closeFileMenu(e.currentTarget); c.patch({ dialog: { kind: 'import' } }); }}>导入准则…</button>
            <hr/>
            <button type="button" role="menuitem" disabled={!s.modelId} onClick={e => { closeFileMenu(e.currentTarget); c.openNewTemplate(''); }}>新建模板</button>
            <button type="button" role="menuitem" disabled={!s.modelId} onClick={e => { closeFileMenu(e.currentTarget); c.patch({ dialog: { kind: 'template-folder', action: 'add', name: '' } }); }}>新建分类…</button>
            <button type="button" role="menuitem" disabled={!s.modelId} onClick={e => { closeFileMenu(e.currentTarget); c.patch({ dialog: { kind: 'template.import' } }); }}>导入模板…</button>
          </>}
        </div>
      </details>
      <button type="button" onClick={() => void c.refresh()}>刷新</button>
    </>;

    const renderDetail = () => {
      if (tab === 'templates' && !template) {
        return <div className="vtsm-empty">
          <EmptyDocSvg/>
          <h2>暂无判读模板</h2>
          <p>在左侧分类树中管理模板，或新建模板后供多个准则复用。</p>
          <div className="vtsm-empty-actions">
            <button type="button" className="primary" disabled={!s.modelId} onClick={() => c.openNewTemplate('')}>+ 新建模板</button>
            <button type="button" disabled={!s.modelId} onClick={() => c.patch({ dialog: { kind: 'template.import' } })}>导入模板…</button>
          </div>
        </div>;
      }
      if (tab === 'profiles' && !profile) {
        return <div className="vtsm-empty">
          <EmptyDocSvg/>
          <h2>暂无判读准则</h2>
          <p>创建判读准则以定义过程判读规则，供测试细则直接引用。</p>
          <div className="vtsm-empty-actions">
            <button type="button" className="primary" disabled={!s.modelId} onClick={() => c.open()}>+ 新建准则</button>
            {s.templates.length > 0 && <button type="button" onClick={() => c.patch({ view: 'templates' })}>从模板浏览</button>}
          </div>
        </div>;
      }

      const title = tab === 'templates' ? template!.name : profile!.name;
      const desc = tab === 'templates' ? template!.description : profile!.description;
      const meta = [
        tab === 'templates' && template!.folder ? String(template!.folder) : '',
        `${allRules.length} 条规则`,
        desc ? String(desc) : '',
      ].filter(Boolean).join(' · ');

      return <div className="vtsm-detail-layout">
        <div className="vtsm-detail-bar">
          <div className="vtsm-detail-title">
            <strong>{title}</strong>
            <span className="vtsm-detail-meta">{meta}</span>
          </div>
          <div className="vtsm-detail-actions">
            <button type="button" className="primary" onClick={() => openDocEditor()}>编辑</button>
            {tab === 'templates' ? <>
              <button type="button" onClick={() => void c.instantiate(template!.templateId)}>创建准则…</button>
              <button type="button" onClick={() => c.patch({ dialog: { kind: 'template.export', templateId: template!.templateId, filename: (template!.name ?? 'template') + '.json' } })}>导出…</button>
              <button type="button" className="vtsm-ghost-danger" onClick={() => c.patch({ dialog: { kind: 'template-remove', template } })}>删除</button>
            </> : <>
              <button type="button" onClick={() => c.patch({ dialog: { kind: 'template-save', name: profile!.name ?? '', folder: s.folders[0] ?? '', profile: copy(profile!) } })}>存为模板…</button>
              {profile!.metadata?.source_template_id && (
                <button type="button" onClick={() => c.patch({
                  dialog: {
                    kind: 'confirm',
                    title: '更新来源模板',
                    message: '用当前准则更新来源模板？模板的稳定规则身份将保留。',
                    action: () => void c.run('更新模板', async () => {
                      await c.request('template.update', { templateId: profile!.metadata.source_template_id, profile });
                      await c.refresh();
                    }),
                  },
                })}>更新来源模板</button>
              )}
              <button type="button" onClick={() => c.patch({ dialog: { kind: 'export', filename: (profile!.name ?? 'monitor') + '.json' } })}>导出…</button>
              <button type="button" className="vtsm-ghost-danger" onClick={() => c.patch({ dialog: { kind: 'remove', profileId: profile!.profile_id, name: profile!.name } })}>删除</button>
            </>}
          </div>
        </div>

        {tab === 'profiles' && profile!.validation && profile!.validation.status !== 'OK' && (
          <div className="vtsm-validation">
            <strong>协议校验：{profile!.validation.status}</strong>
            {[...(profile!.validation.errors ?? []), ...(profile!.validation.warnings ?? [])].map((text: string, i: number) => <p key={i}>{text}</p>)}
            <button type="button" onClick={() => void c.run('绑定当前协议', async () => {
              const r = await c.request('bind', { profile });
              c.open(r.profile);
              c.edit({ dirty: true });
            })}>重新绑定当前协议…</button>
          </div>
        )}

        <section className="vtsm-section vtsm-overview-card">
          <header>
            <strong>规则总览</strong>
            <span>{allRules.length} 条规则</span>
          </header>
          <div className="vtsm-overview-scroll">
            {allRules.length ? (
              <table>
                <thead>
                  <tr>
                    <th style={{ width: '24%' }}>分组 / 规则</th>
                    <th style={{ width: '12%' }}>判读模式</th>
                    <th style={{ width: '24%' }}>判读区间</th>
                    <th style={{ width: tab === 'profiles' ? '30%' : '40%' }}>判读内容</th>
                    {tab === 'profiles' && <th style={{ width: '10%' }}>状态</th>}
                  </tr>
                </thead>
                <tbody>
                  {allRules.map((r: Json) => {
                    const views = ((r.assertion?.criteria ?? []) as Json[]).map(v => criterionView(v, definitions));
                    return <tr key={r.rule_id} className={ruleId === r.rule_id ? 'selected' : ''}
                      onClick={() => setRuleId(r.rule_id)}
                      onDoubleClick={() => openDocEditor(r.rule_id)}>
                      <td title={`${r.group} / ${r.name}`}>{r.group} / {r.name}</td>
                      <td>{modes.find(m => m[0] === r.judgement_interval?.requirement)?.[1] ?? '—'}</td>
                      <td title={intervalSummary(r)}>{intervalSummary(r)}</td>
                      <td title={views.map(v => v.title).join(' · ')}>
                        {views.length ? views.map((v, i) =>
                          <React.Fragment key={i}>{i > 0 && ' · '}<WithId text={v.summary} detail={v.detail}/></React.Fragment>) : '—'}
                      </td>
                      {tab === 'profiles' && <td>{r.enabled ? '已启用' : '已禁用'}</td>}
                    </tr>;
                  })}
                </tbody>
              </table>
            ) : (
              <div className="vtsm-table-empty">
                <p>当前{tab === 'templates' ? '模板' : '准则'}暂无规则。</p>
                <button type="button" onClick={() => openDocEditor()}>打开编辑器添加规则</button>
              </div>
            )}
          </div>
        </section>

        {selectedRule && (
          <section className="vtsm-section vtsm-rule-detail">
            <header>
              <strong>{selectedRule.name}</strong>
              <span>{modes.find(m => m[0] === selectedRule.judgement_interval?.requirement)?.[1] ?? ''}</span>
              <span className="vtsm-flex"/>
              <button type="button" onClick={() => openDocEditor(selectedRule.rule_id)}>编辑此规则</button>
            </header>
            {selectedRule.description && <p className="vtsm-muted">{selectedRule.description}</p>}
            <div className="vtsm-rule-criteria-list">
              {(selectedRule.assertion?.criteria ?? []).map((v: Json) => {
                const view = criterionView(v, definitions);
                return <div key={v.criterion_id}><WithId text={view.summary} detail={view.detail}/></div>;
              })}
            </div>
          </section>
        )}
      </div>;
    };

    return <DialogErrorContext.Provider value={s.error}>
      <div className="vtsm-shell vt-message-anchor">
        <WorkbenchHeader kind="monitoring" model={model?.name}>{headerActions}</WorkbenchHeader>
        <FloatingMessages>{!s.dialog && <FloatingMessage text={s.error} tone="error" dismiss={() => c.patch({ error: '' })}/>}</FloatingMessages>
        <div className="vtsm-workspace">
          <main className="vtsm-content">{renderDetail()}</main>
        </div>
        <w.EventLog active={visible} modelId={s.modelId} modelCode={model?.code}/>
        {s.editor && <TelemetrySearch.Provider value={links.telemetrySelection?.search}><ProfileEditor controller={c} state={s} picker={picker}/></TelemetrySearch.Provider>}
        {s.composer && <Composer controller={c} state={s}/>}
        {s.dialog && <Dialogs controller={c} state={s} openReport={w.report ? openReport : undefined} definitions={picker.definitions()} sources={shared.sources.filter(source => source.modelId === s.modelId)}/>}
      </div>
    </DialogErrorContext.Provider>;
  }

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: -88, label: '判读' }, ({ size }) => <FeatureMark kind="monitoring" size={size}/>));
  ctx.slots.inject('vtsuite.explorer', () => ctx.slots.register({ name: 'vtsuite.explorer', id: PANEL }, Explorer));
  const MainWorkspace = retainedPanel(ctx, library, PANEL, Workspace);
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL }, ownedPanel(library, PANEL, MainWorkspace)));
}

function Composer({ controller: c, state: s }: { controller: MonitorController; state: MonitorState }) {
  const v = s.composer!;
  const target = s.profiles.find(p => p.profile_id === v.target);
  const update = (patch: Json) => c.patch({ composer: { ...v, ...patch } });
  return <Modal title="加入判读准则" onClose={() => c.patch({ composer: undefined })} footer={<><button onClick={() => c.patch({ composer: undefined })}>取消</button><button disabled={!v.definitions.length || (!v.target && !v.name.trim())} onClick={() => c.composed()}>进入准则编辑器</button></>}>
    <Choice label="目标准则" value={v.target} items={[['', '新建准则'], ...s.profiles.filter(p => p.runtime?.state === 'STOPPED').map(p => [p.profile_id, p.name])]} onChange={target => update({ target, groupId: '' })}/>
    {!v.target && <label>新名称<input value={v.name} onChange={e => update({ name: e.target.value })}/></label>}
    <Choice label="规则分组" value={v.groupId} items={[['', '新建分组'], ...(target?.groups ?? []).map((g: Json) => [g.group_id, g.name])]} onChange={groupId => update({ groupId })}/>
    {!v.groupId && <label>新分组<input value={v.groupName} onChange={e => update({ groupName: e.target.value })}/></label>}
    <p>已选 {v.definitions.length} 项遥测；每项将生成一条目标待设置的规则。</p>
  </Modal>;
}

function Dialogs({ controller: c, state: s, sources, definitions, openReport }: { openReport?: (profileId: string, sessionId: string) => void; controller: MonitorController; state: MonitorState; sources: Json[]; definitions: Json[] }) {
  const d = s.dialog!;
  const close = () => c.patch({ dialog: undefined });
  const patch = (v: Json) => c.patch({ dialog: { ...d, ...v } });
  const profile = s.profiles.find(p => p.profile_id === (d.profileId ?? s.selected));
  const perform = (label: string, fn: () => Promise<void>) => void c.run(label, fn);

  if (d.kind === 'confirm') return <Modal title={d.title} onClose={close} footer={<><button onClick={close}>取消</button><button onClick={() => { close(); d.action(); }}>确定</button></>}><p>{d.message}</p></Modal>;
  if (d.kind === 'profile-save-as') return <Modal title={d.template ? '判读模板另存为' : '判读准则另存为'} onClose={close} footer={<><button onClick={close}>取消</button><button disabled={!d.name.trim()} onClick={() => perform('另存', async () => { const p = independent(persistableProfile(d.profile)); p.name = d.name; if (d.template) await c.request('template.save', { template: { name: d.name, description: p.description, folder: d.template.folder, profile: p } }); else await c.request('save', { profile: p }); c.patch({ dialog: undefined, editor: undefined, ...(d.template ? { view: 'templates' } : { selected: p.profile_id, view: 'overview' }) }); await c.refresh(); })}>保存</button></>}><label>新名称<input value={d.name} onChange={e => patch({ name: e.target.value })}/></label></Modal>;
  if (d.kind === 'close-editor') return <Modal title="保存修改" onClose={close} footer={<><button onClick={close}>取消</button><button onClick={() => c.patch({ editor: undefined, dialog: undefined })}>放弃修改</button><button onClick={() => perform('保存', async () => { await c.save(true); if (!c.getSnapshot().editor) close(); })}>保存</button></>}><p>当前内容有未保存的修改。</p></Modal>;
  if (d.kind === 'remove' || d.kind === 'template-remove') return <Modal title="删除确认" onClose={close} footer={<><button onClick={close}>取消</button><button onClick={() => perform('删除', async () => { const targetProfileId = d.profileId ?? s.selected; await c.request(d.kind === 'remove' ? 'remove' : 'template.remove', d.kind === 'remove' ? { profileId: targetProfileId } : { templateId: d.template.templateId }); close(); if (d.kind === 'remove' && targetProfileId === s.selected) c.patch({ selected: '' }); if (d.kind === 'template-remove' && d.template.templateId === s.selectedTemplate) c.patch({ selectedTemplate: '' }); await c.refresh(); })}>删除</button></>}><p>删除“{d.template?.name ?? d.name ?? profile?.name}”？</p></Modal>;
  if (d.kind === 'reminders') return <Modal wide title="当前准则无更新提醒" onClose={close} footer={<button onClick={close}>关闭</button>}><table><thead><tr><th>遥测</th><th>未更新时长</th><th>规则</th></tr></thead><tbody>{(s.runtime.reminders ?? []).map((r: Json) => <tr key={r.telemetryId}><td>{r.name} ({r.telemetryId})</td><td>{r.elapsedMs / 1000} s</td><td>{r.ruleIds.join('、')}</td></tr>)}</tbody></table></Modal>;
  if (d.kind === 'template-save') return <Modal title="另存为判读模板" onClose={close} footer={<><button onClick={close}>取消</button><button disabled={!d.name.trim()} onClick={() => perform('保存模板', async () => { const r = await c.request('template.save', { template: { name: d.name, folder: d.folder, profile: d.profile } }); close(); if (r.template?.templateId) c.patch({ selectedTemplate: r.template.templateId, view: 'templates' }); await c.refresh(); })}>保存</button></>}><label>名称<input value={d.name} onChange={e => patch({ name: e.target.value })}/></label><label>分类<input list="monitor-template-folders" value={d.folder} placeholder="留空表示根目录" onChange={e => patch({ folder: e.target.value })}/><datalist id="monitor-template-folders">{s.folders.map(folder => <option key={folder}>{folder}</option>)}</datalist></label></Modal>;
  if (d.kind === 'template-folder') return <Modal title={d.action === 'remove' ? '删除分类' : d.action === 'rename' ? '重命名分类' : '新建分类'} onClose={close} footer={<><button onClick={close}>取消</button><button disabled={d.action !== 'remove' && !(d.action === 'rename' ? d.newName : d.name)?.trim()} onClick={() => perform('更新分类', async () => { await c.request('template.folder', d); close(); await c.refresh(); })}>{d.action === 'remove' ? '删除' : '确定'}</button></>}><p>{d.action === 'remove' ? `删除分类“${d.name}”？` : '分类名称'}</p>{d.action !== 'remove' && <input value={d.action === 'rename' ? d.newName : d.name} onChange={e => patch({ [d.action === 'rename' ? 'newName' : 'name']: e.target.value })}/>}</Modal>;
  if (d.kind === 'insert-templates') return <TemplateInsert controller={c} state={s} definitions={definitions} onClose={close}/>;
  if (d.kind === 'template-create') return <Modal wide title="基于模板创建判读准则" onClose={close} footer={<><button onClick={close}>取消</button><button disabled={!d.name.trim()} onClick={() => { c.open({ ...d.profile, name: d.name }); c.edit({ dirty: true }); }}>进入准则编辑器</button></>}><label>准则名称<input value={d.name} onChange={e => patch({ name: e.target.value })}/></label><table><thead><tr><th>规则</th><th>遥测匹配</th></tr></thead><tbody>{d.profile.groups.flatMap((g: Json) => g.rules).map((r: Json) => <tr key={r.rule_id}><td>{r.name}</td><td>{r.assertion.criteria.map(criteriaSummary).join('；')}</td></tr>)}</tbody></table>{[...(d.validation?.errors ?? []), ...(d.validation?.warnings ?? [])].map((text: string, i: number) => <p key={i}>{text}</p>)}<p>未匹配的判据保留在草稿中；进入编辑器后可通过浏览选取重新绑定。</p></Modal>;
  if (d.kind === 'history') return <Modal wide title="历史监视记录" onClose={close} footer={<><button disabled={!d.sessionId || d.offset === 0} onClick={() => perform('读取历史记录', async () => { const offset = Math.max(0, d.offset - 100), result = await c.request('events', { profileId: s.selected, sessionId: d.sessionId, offset, limit: 100 }); patch({ offset, events: result.events }); })}>上一页</button><span>第 {Math.floor(d.offset / 100) + 1} 页</span><button disabled={!d.sessionId || d.events.length < 100} onClick={() => perform('读取历史记录', async () => { const offset = d.offset + 100, result = await c.request('events', { profileId: s.selected, sessionId: d.sessionId, offset, limit: 100 }); patch({ offset, events: result.events }); })}>下一页</button>{openReport && <button disabled={!d.sessionId || !!s.busy || ['RUNNING', 'PAUSED'].includes(d.sessions.find((entry: Json) => entry.session_id === d.sessionId)?.state)} onClick={() => openReport(s.selected, d.sessionId)}>查看报告</button>}<button disabled={!d.sessionId} onClick={() => patch({ kind: 'exportEvents', filename: 'monitor-events.jsonl' })}>导出本次运行…</button><button onClick={close}>关闭</button></>}><Choice label="运行记录" value={d.sessionId ?? ''} items={[['', '选择一次运行'], ...d.sessions.map((session: Json) => [session.session_id, session.started_at ? new Date(session.started_at).toLocaleString() : session.session_id])]} onChange={sessionId => perform('读取历史记录', async () => { if (!sessionId) { patch({ sessionId: '', offset: 0, events: [] }); return; } const result = await c.request('events', { profileId: s.selected, sessionId, limit: 100 }); patch({ sessionId, offset: 0, events: result.events }); })}/><table><thead><tr><th>时间</th><th>规则</th><th>事件</th></tr></thead><tbody>{d.events.map((e: Json) => <tr key={e.event_id}><td>{e.recorded_at_utc}</td><td>{e.rule_name}</td><td>{eventStatus(e.kind,e)}</td></tr>)}</tbody></table></Modal>;
  if (d.kind === 'export' || d.kind === 'exportEvents' || d.kind === 'import' || d.kind === 'template.import' || d.kind === 'template.export') {
    const dirs = sources.filter(source => source.type === 'directory');
    const sourceId = d.sourceId ?? dirs[0]?.id;
    const title = d.kind === 'import' ? '导入判读准则' : d.kind === 'template.import' ? '导入判读模板' : '导出判读文件';
    return <Modal title={title} onClose={close} footer={<><button onClick={close}>取消</button><button disabled={!sourceId || !d.filename} onClick={() => perform('读写判读文件', async () => { if (d.kind === 'import' || d.kind === 'template.import') { const payload = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify([sourceId, d.filename])))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, ''); const r = await c.request(d.kind, { resourceId: 'vts1.' + payload }); close(); c.open(r.template?.profile ?? r.profile, r.template); c.edit({ dirty: true }); } else { await c.request(d.kind, { templateId: d.templateId, profileId: s.selected, sessionId: d.sessionId, saveTo: { sourceId, relativePath: d.filename } }); close(); } })}>确定</button></>}><Choice label="型号已登记目录" value={sourceId ?? ''} items={dirs.map(source => [source.id, source.displayName || source.absolutePath])} onChange={sourceId => patch({ sourceId })}/><label>文件名 / 相对路径<input value={d.filename ?? ''} onChange={e => patch({ filename: e.target.value })}/></label>{s.error && <p role="alert">{s.error}</p>}</Modal>;
  }
  return null;
}
