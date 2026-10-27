import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import ExcelJS from 'exceljs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
export async function docx(filename: string, content: string) {
  const xml = content.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  await writeFile(filename, zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8(`<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${xml}</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`),
  }));
}
export async function fixtures(root: string) {
  await mkdir(path.join(root, '子目录'), { recursive: true });
  await docx(path.join(root, '姿态控制 技术说明.docx'), '姿态控制验收资料：本文件介绍姿态测量、三轴闭环控制和故障处理。版本一。');
  await writeFile(path.join(root, '数据.json'), '{"名称":"姿态控制","版本":1}');
  await writeFile(path.join(root, '说明.txt'), '\uFEFF这是一份 UTF-8 测试资料。');
  await writeFile(path.join(root, '子目录', 'English file with spaces.md'), '# English nested document');
  const book = new ExcelJS.Workbook(); const sheet = book.addWorksheet('试验数据');
  sheet.addRow(['项目', '结果']); sheet.addRow(['姿态精度', 0.1]); sheet.getCell('C2').value = { formula: 'B2*2', result: 0.2 };
  await book.xlsx.writeFile(path.join(root, '试验.xlsx'));
  const pdf = await PDFDocument.create(); const page = pdf.addPage(); const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText('Attitude control reference PDF version one.', { x: 50, y: 700, size: 12, font });
  await writeFile(path.join(root, 'reference.pdf'), await pdf.save({ useObjectStreams: false }));
}
