import React from 'react';
import { packetDestination, type TelemetryController, type TmState } from './controller.js';

export function ImportPicker({ controller, busy }: { controller: TelemetryController; busy: boolean }) {
  return <div className="vtm-import-sources">
    {[false, true].map(folder => <button type="button" key={String(folder)} disabled={busy}
      onClick={() => void controller.pickImportProtocol(folder)}>
      <svg aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" fill="none"
        stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round">
        {folder ? <path d="M3 7V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7Zm0 3h18"/>
          : <path d="M5 3h9l5 5v13H5ZM14 3v6h5M9 13h6m-6 4h4"/>}
      </svg>
      <span><strong>{folder ? '选择协议文件夹' : '选择协议文件'}</strong>
        <small>{folder ? '合并文件夹中的 XLSX 工作簿' : '支持 JSON、XML、XLSX、XLS、LZP、DOCX'}</small>
      </span>
      <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="m6 3 5 5-5 5"/></svg>
    </button>)}
  </div>;
}

type Panel = 'table' | 'settings' | 'issues' | 'mapping';
type TabProps = {
  panel: Panel; onSelect(panel: Panel): void; count: number; packetOnly: boolean;
  mapping: boolean; offsetError: boolean; errors: number; warnings: number;
};

export function ImportReviewTabs({ panel, onSelect, count, packetOnly, mapping, offsetError, errors, warnings }: TabProps) {
  return <nav className="vtm-review-tabs vtm-import-tabs" aria-label="导入视图">
    <button aria-pressed={panel === 'table'} onClick={() => onSelect('table')}>遥测预览 <span>{count}</span></button>
    <button aria-pressed={panel === 'settings'} onClick={() => onSelect('settings')}>{packetOnly ? '分包设置' : '协议设置'}</button>
    {mapping && <button aria-pressed={panel === 'mapping'} disabled={offsetError}
      title={offsetError ? '请先修正报文偏置' : undefined} onClick={() => onSelect('mapping')}>来源映射</button>}
    <button aria-pressed={panel === 'issues'} onClick={() => onSelect('issues')}>校验结果
      {errors > 0 && <span className="vtm-error-count">{errors} 错误</span>}
      {warnings > 0 && <span className="vtm-warning-count">{warnings} 警告</span>}
    </button>
  </nav>;
}

function importActionLabel(editor: TmState['editor']) {
  const packet = packetDestination(editor);
  if (editor?.importTarget?.replaceFlat) return '替换未分包遥测草稿';
  if (editor?.importDraft?.protocolSetResourceId) return '确认当前来源';
  if (!packet) return editor?.importTarget ? '合并至草稿' : '确认导入…';
  return !packet.packetId ? '新建分包并加入草稿' : packet.replace ? '替换分包草稿' : '追加至分包草稿';
}

export function ImportFooter({ controller, state }: { controller: TelemetryController; state: TmState }) {
  const editor = state.editor, draft = editor?.importDraft;
  if (!editor || !draft) return null;
  const packet = packetDestination(editor);
  const nameMissing = packet && !packet.packetId && !packet.name.trim();
  const review = !!draft.warningReviewRequired && Number(draft.warningTotal) > 0;
  const errors = Number(draft.errorTotal ?? 0);
  const packets = editor.metadata?.telemetryModel?.packets?.length ?? 0;
  return <>
    <div className="vtm-import-status">
      {nameMissing ? <span className="vtm-error-count">请输入新分包名称</span>
        : errors > 0 ? <span className="vtm-error-count">有 {errors} 项错误，请修正后重新校验</span>
        : review ? <label className="vtm-warning-review-ack">
          <input type="checkbox" checked={!!draft.warningReviewAccepted} disabled={!!state.busy}
            onChange={event => controller.patchEditor({ importDraft: {
              ...draft, warningReviewAccepted: event.target.checked,
            } })}/>
          已核对 {draft.warningTotal} 项警告，确认继续导入
        </label>
        : <span>{packets > 0 && packets + ' 个分包 · '}{editor.definitions.length} 项遥测</span>}
    </div>
    <button onClick={() => controller.closeEditor()}>取消</button>
    <button className="vtm-review-primary"
      disabled={!!state.busy || !!editor.offsetError || !!nameMissing || (review && !errors && !draft.warningReviewAccepted)}
      onClick={() => void controller.confirmImport()}>
      {errors > 0 ? '重新校验' : importActionLabel(editor)}
    </button>
  </>;
}
