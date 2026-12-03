export const reportSections = ['overview', 'figures', 'table', 'notes'] as const;
export type ReportSection = typeof reportSections[number];
export const reportSectionNames: Record<ReportSection, string> = {
  overview: '查询概况', figures: '绘图', table: '数据表预览', notes: '说明',
};
export interface HistoryReportTemplate {
  id: string;
  name: string;
  title: string;
  notes: string;
  sections: ReportSection[];
  previewRows: number;
}
export const defaultReportTemplate: HistoryReportTemplate = {
  id: '', name: '默认模板', title: '遥测历史查询报告', notes: '',
  sections: ['overview', 'figures', 'table'], previewRows: 60,
};

export function parseReportTemplate(input: unknown): HistoryReportTemplate {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('报告模板格式无效。');
  const value = input as Record<string, unknown>;
  const text = (name: string, max: number) => {
    if (typeof value[name] !== 'string' || value[name].length > max) throw new Error('报告模板文字无效。');
    return value[name].trim();
  };
  const id = text('id', 60), name = text('name', 80), title = text('title', 150), notes = text('notes', 4000);
  const sections = value.sections;
  if (!name || !title || !Array.isArray(sections) || !sections.length || new Set(sections).size !== sections.length
      || sections.some(section => !reportSections.includes(section))) throw new Error('请填写模板名称、标题并选择报告章节。');
  if (typeof value.previewRows !== 'number' || !Number.isInteger(value.previewRows)
      || value.previewRows < 1 || value.previewRows > 100) throw new Error('预览行数须为 1–100。');
  return { id, name, title, notes, sections: sections as ReportSection[], previewRows: value.previewRows };
}
