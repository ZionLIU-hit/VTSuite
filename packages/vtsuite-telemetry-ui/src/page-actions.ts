import type { Page, TelemetryController, TmState } from './controller.js';

export interface PageAction { label: string; run(): void }

export function newTelemetryPageActions(controller: TelemetryController): PageAction[] {
  return [
    { label: '新建临时表页', run: () => void controller.addPage() },
    { label: '新建临时绘图', run: () => void controller.addPlotPage() },
  ];
}

export function telemetryPageActions(controller: TelemetryController, state: TmState, page: Page): PageAction[] {
  const dialog = (kind: string) => () => controller.patch({ modal: { kind, page } });
  const plot = page.layout?.kind === 'plot';
  const actions: PageAction[] = [
    { label: page.saved ? '保存页面修改' : '保存为常用页面', run: () => void controller.savePage(page) },
    { label: '重命名…', run: dialog('rename-page') },
    { label: '设置分类…', run: dialog('page-category') },
  ];
  if (!plot) actions.push({ label: '遥测顺序 / 页面成员…', run: dialog('page-refs') });
  actions.push({ label: '复制页面', run: () => void controller.copyPage(page) });
  if (!plot && !page.saved) {
    actions.push({ label: '另存为常用页面', run: () => void controller.copyPage(page, true) });
  }
  if ((state.protocol?.setMetadata ?? state.metadata)?.documentType === 'vtm.protocol-set'
      && (!page.protocolResourceId || page.protocolResourceId === state.protocol?.resourceId)) {
    actions.push({ label: '保存到当前协议集', run: () => void controller.savePageToProtocolSet(page) });
  }
  actions.push({ label: page.saved ? '删除常用页面…' : '删除临时页面…', run: dialog('delete-page') });
  return actions;
}
