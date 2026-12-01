export type DirectoryFileActionIntent = 'open' | 'add-source' | 'sources' | 'export';

export interface DirectoryFileAction {
  label: string;
  intent: DirectoryFileActionIntent;
}

/** Keep browse-file actions tied to the content classifier, never just the filename extension. */
export function directoryFileActions(kind: string | null | undefined): DirectoryFileAction[] {
  if (kind === 'set') return [
    { label: '加载协议集', intent: 'open' },
    { label: '添加 / 编辑协议来源…', intent: 'sources' },
    { label: '导出协议集…', intent: 'export' },
  ];
  if (kind === 'protocol') return [
    { label: '编辑遥测协议…', intent: 'open' },
    { label: '加入协议集…', intent: 'add-source' },
    { label: '导出遥测协议…', intent: 'export' },
  ];
  if (kind === 'external') return [{ label: '导入遥测协议…', intent: 'open' }];
  return [{ label: '打开文件', intent: 'open' }];
}
