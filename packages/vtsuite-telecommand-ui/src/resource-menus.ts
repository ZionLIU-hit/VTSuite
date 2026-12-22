export type ResourceContext = 'protocol-empty' | 'protocol-category' | 'protocol-command' | 'protocol-commands' | 'bin-empty' | 'bin-file' | 'bin-files' | 'bin-directory';
export interface ResourceMenuItem { id: string; label: string; separatorBefore?: boolean }

export function newProtocolModal(commands: readonly Record<string, any>[], category = '未分类') {
  const used = new Set(commands.map(command => String(command.command_id).toUpperCase()));
  let index = 1;
  while (used.has('TC_' + String(index).padStart(3, '0'))) index++;
  return { kind: 'command-new' as const, name: '新协议', commandId: 'TC_' + String(index).padStart(3, '0'), category };
}

const menus: Record<ResourceContext, readonly ResourceMenuItem[]> = {
  'protocol-empty': [
    { id: 'command-new', label: '新增协议' },
    { id: 'category-new', label: '新建分类', separatorBefore: true },
    { id: 'protocol-refresh', label: '刷新指令树', separatorBefore: true },
  ],
  'protocol-category': [
    { id: 'command-new', label: '在此分类中新增协议' },
    { id: 'category-new', label: '新建分类' },
    { id: 'category-copy', label: '复制分类' },
    { id: 'category-move', label: '移动分类' },
    { id: 'category-export', label: '导出此分类…' },
    { id: 'category-rename', label: '重命名分类', separatorBefore: true },
    { id: 'category-remove', label: '删除分类' },
    { id: 'category-toggle', label: '展开 / 收起', separatorBefore: true },
  ],
  'protocol-command': [
    { id: 'command-edit', label: '编辑指令' },
    { id: 'command-generate', label: '在指令生成中使用', separatorBefore: true },
    { id: 'command-clone', label: '复制指令' },
    { id: 'command-export', label: '导出指令…' },
    { id: 'command-move', label: '移动分类', separatorBefore: true },
    { id: 'command-remove', label: '删除指令' },
  ],
  'protocol-commands': [
    { id: 'command-copy-batch', label: '复制所选指令' },
    { id: 'command-export-batch', label: '导出所选指令…' },
    { id: 'command-move-batch', label: '批量移动分类' },
    { id: 'command-remove-batch', label: '批量删除指令', separatorBefore: true },
  ],
  'bin-empty': [
    { id: 'bin-open-file', label: '加载 BIN 文件' },
    { id: 'bin-open-directory', label: '加载 BIN 文件夹' },
    { id: 'bin-load-all', label: '加载全部已登记的指令目录' },
    { id: 'bin-refresh', label: '刷新工作集', separatorBefore: true },
    { id: 'bin-clear', label: '清空工作集', separatorBefore: true },
  ],
  'bin-file': [
    { id: 'bin-enqueue', label: '加入待发区' },
    { id: 'bin-edit', label: '编辑指令…', separatorBefore: true },
    { id: 'bin-decode', label: '反解指令' },
    { id: 'bin-verify', label: '验证内容' },
    { id: 'bin-export', label: '复制 / 导出', separatorBefore: true },
    { id: 'bin-locate', label: '定位文件' },
    { id: 'bin-remove', label: '从工作集移除', separatorBefore: true },
  ],
  'bin-files': [
    { id: 'bin-enqueue', label: '将所选指令加入待发区' },
    { id: 'bin-batch-interface', label: '批量设置接口与封装…' },
    { id: 'bin-remove-batch', label: '从工作集移除所选 BIN', separatorBefore: true },
  ],
  'bin-directory': [
    { id: 'bin-refresh', label: '重新加载此目录及子目录' },
    { id: 'bin-batch-interface', label: '批量设置接口与封装…' },
    { id: 'bin-locate', label: '定位文件夹', separatorBefore: true },
    { id: 'bin-remove-directory', label: '取消加载此目录及子目录…', separatorBefore: true },
  ],
};

export function resourceMenuItems(context: ResourceContext): ResourceMenuItem[] {
  return menus[context].map(item => ({ ...item }));
}

export function forbiddenResourceMenuItems(context: ResourceContext): readonly string[] {
  return context.startsWith('protocol-')
    ? ['bin-open-file', 'bin-open-directory', 'bin-import', 'bin-clear', 'bin-edit', 'bin-enqueue', 'bin-remove']
    : ['protocol-new', 'command-new', 'command-edit', 'command-clone', 'command-move', 'command-remove', 'category-new', 'category-rename', 'category-remove', 'protocol-save'];
}
