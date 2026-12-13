"""Render immutable VTSuite test evidence with the private document runtime."""

import csv
import json
import os
import re
import sys
from pathlib import Path
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile


MODEL_FIELDS = (
    ("型号", "modelId"),
    ("运行编号", "runId"),
    ("细则", "name"),
    ("细则编号", "specificationId"),
    ("发布版次", "publicationRevision"),
    ("运行模式", "mode"),
    ("运行结果", "status"),
    ("开始时间（UTC）", "startedAtUtc"),
    ("结束时间（UTC）", "finishedAtUtc"),
    ("归档时间（UTC）", "archivedAtUtc"),
    ("步骤数", "stepCount"),
    ("异常数", "abnormalCount"),
)
STEP_HEADERS = ("序号", "步骤编号", "步骤", "状态", "开始时间（UTC）", "结束时间（UTC）", "诊断 / 实测值")
ABNORMAL_HEADERS = ("异常编号", "步骤编号", "异常类型", "发生时间（UTC）", "异常说明", "解除状态")
ACK_HEADERS = ("异常编号", "操作人", "解除时间（UTC）", "解除原因")
COMMAND_HEADERS = ("步骤编号", "指令代号", "接口", "载荷 HEX", "线路 HEX", "校验摘要 SHA-256")
EVENT_HEADERS = ("事件编号", "监视准则", "事件", "类别 / 状态", "发生时间（UTC）", "详情")


def pick(item, *keys):
    for key in keys:
        value = item.get(key)
        if value is not None:
            return value
    return ""


def text(value):
    if value is None:
        return ""
    if isinstance(value, (dict, list, bool)):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return str(value)


def plain_xml(value):
    return re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]", "\ufffd", text(value))


def records(item, *keys):
    value = pick(item, *keys)
    if not isinstance(value, list):
        return []
    return [entry if isinstance(entry, dict) else {"value": entry} for entry in value]


def names_by_step(publication):
    spec = pick(publication, "specification", "spec", "source_spec")
    if not isinstance(spec, dict):
        return {}
    return {
        pick(step, "step_id", "stepId", "id"): pick(step, "step_name", "name", "title", "description")
        for step in records(spec, "steps")
    }


def labels_for(ack):
    ids = pick(ack, "abnormalIds", "abnormalId", "id", "eventId")
    return ids if isinstance(ids, list) else [ids]


def operator_name(ack):
    operator = pick(ack, "operator", "actor", "operatorName")
    if isinstance(operator, dict):
        return pick(operator, "displayName", "name", "userId", "sessionId") or "工作台操作员"
    return operator or "工作台操作员"


def command_rows(publication):
    for step in records(publication, "frozen_steps", "frozenSteps"):
        step_id = pick(step, "step_id", "stepId", "id")
        groups = [step] + records(step, "compiled_branches", "compiledBranches")
        for group in groups:
            for command in records(group, "compiled_commands", "compiledCommands", "commands"):
                interface = pick(command, "target_type", "targetType", "interface_snapshot", "interfaceSnapshot")
                yield (step_id, pick(command, "command_id", "commandId"), interface,
                       pick(command, "command_payload_hex", "commandPayloadHex", "payloadHex"),
                       pick(command, "wire_hex", "wireHex"), pick(command, "payload_sha256", "payloadSha256", "sha256"))


def sections(snapshot):
    summary, run, publication = (snapshot[key] for key in ("summary", "run", "publication"))
    acks = records(snapshot, "acknowledgements")
    disposed = {item for ack in acks for item in labels_for(ack)}
    summary_rows = [(label, summary.get(key)) for label, key in MODEL_FIELDS]
    summary_rows.extend((label, run[key]) for label, key in (("结果代码", "failureCode"), ("结果说明", "message"))
                        if run.get(key))
    summary_rows.append(("证据 SHA-256", snapshot["evidenceSha256"]))
    details = [
        ("运行摘要", ("项目", "记录值"), summary_rows),
    ]
    names = names_by_step(publication)
    step_rows = []
    for index, row in enumerate(records(run, "steps"), start=1):
        step_id = pick(row, "stepId", "step_id", "id")
        step_rows.append((pick(row, "sequence", "index", "position") or index, step_id,
                          pick(row, "name", "stepName", "step_name", "title") or names.get(step_id, ""),
                          pick(row, "status", "state", "verdict"), pick(row, "startedAtUtc", "startedUtc", "startedAt"),
                          pick(row, "finishedAtUtc", "finishedUtc", "finishedAt"),
                          pick(row, "diagnostics", "blocking", "evidence", "reason", "message", "value")))
    details.append(("步骤明细", STEP_HEADERS, step_rows))
    abnormal_rows = []
    for row in records(run, "abnormalities", "abnormals", "anomalies"):
        abnormal_id = pick(row, "abnormalId", "id", "eventId")
        abnormal_rows.append((abnormal_id, pick(row, "stepId", "step_id"), pick(row, "code", "severity", "status"),
                              pick(row, "timestampUtc", "occurredAtUtc", "atUtc", "timeUtc"),
                              pick(row, "summary", "message", "description", "reason", "value"),
                              "已解除" if abnormal_id in disposed or pick(row, "acknowledgedAtUtc") else "待处置"))
    details.append(("异常记录", ABNORMAL_HEADERS, abnormal_rows))
    details.append(("异常解除", ACK_HEADERS, [
        ("、".join(map(text, labels_for(row))), operator_name(row),
         pick(row, "acknowledgedAtUtc", "timestampUtc", "atUtc"), pick(row, "reason", "value"))
        for row in acks
    ]))
    details.append(("过程监视", EVENT_HEADERS, [
        (pick(row, "event_id", "eventId", "id"), pick(row, "rule_name", "rule_id", "stepId", "step_id"),
         pick(row, "kind", "type", "name"), pick(row, "event_class", "status", "state", "severity"),
         pick(row, "occurred_at_utc", "timestampUtc", "occurredAtUtc", "atUtc"),
         pick(row, "summary", "message", "details", "evidence", "value"))
        for row in records(run, "monitorEvents", "monitoringEvents", "monitoring_events", "events")
    ]))
    details.append(("固化指令", COMMAND_HEADERS, list(command_rows(publication))))
    return details


def evidence_rows(snapshot):
    # 12,000 code points stay within the spreadsheet cell limit even as UTF-16 surrogate pairs.
    for name in ("run", "publication", "acknowledgements"):
        encoded = text(snapshot[name])
        chunk_size = 12_000
        for offset in range(0, len(encoded), chunk_size):
            yield (name, offset // chunk_size + 1, encoded[offset:offset + chunk_size])


def safe_csv_cell(value):
    value = text(value)
    if value.startswith(("\t", "\r", "\n")) or value.lstrip().startswith(("=", "+", "-", "@")):
        return "'" + value
    return value


def write_csv(snapshot, destination):
    with destination.open("w", encoding="utf-8-sig", newline="") as stream:
        writer = csv.writer(stream)
        details = sections(snapshot)
        # A JSON string is safe in a spreadsheet and can be decoded to the exact
        # fragment even when that fragment starts with a formula character.
        evidence = ("原始证据", ("区段", "分片", "JSON 字符串"),
                    ((name, index, json.dumps(fragment, ensure_ascii=False))
                     for name, index, fragment in evidence_rows(snapshot)))
        writer.writerow(("分区", "项目 1", "项目 2", "项目 3", "项目 4", "项目 5", "项目 6", "项目 7"))
        for name, headers, rows in [*details, evidence]:
            writer.writerow((name, *headers))
            for row in rows:
                writer.writerow((name, *map(safe_csv_cell, row)))


XML_START = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
SPREADSHEET = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
DOCUMENT_RELS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PACKAGE_RELS = "http://schemas.openxmlformats.org/package/2006/relationships"


def workbook_styles():
    return f'''{XML_START}<styleSheet xmlns="{SPREADSHEET}">
<fonts count="2"><font><sz val="11"/><name val="Microsoft YaHei"/></font>
<font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Microsoft YaHei"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill>
<fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FF28465E"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>'''


def worksheet_rows(headers, rows, widths):
    columns = "".join(f'<col min="{i}" max="{i}" width="{width}" customWidth="1"/>'
                      for i, width in enumerate(widths, start=1))
    yield (f'{XML_START}<worksheet xmlns="{SPREADSHEET}"><sheetViews><sheetView workbookViewId="0">'
           '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
           '</sheetView></sheetViews><sheetFormatPr defaultRowHeight="16"/>'
           f'<cols>{columns}</cols><sheetData>')
    final_row = 1
    cells = "".join(f'<c r="{chr(65+i)}1" s="1" t="inlineStr"><is><t>{escape(plain_xml(value))}</t></is></c>'
                    for i, value in enumerate(headers))
    yield f'<row r="1" ht="22" customHeight="1">{cells}</row>'
    for final_row, row in enumerate(rows, start=2):
        cells = "".join(f'<c r="{chr(65+i)}{final_row}" t="inlineStr"><is>'
                        f'<t xml:space="preserve">{escape(plain_xml(value)[:12_000])}</t></is></c>'
                        for i, value in enumerate(row))
        yield f'<row r="{final_row}">{cells}</row>'
    yield f'</sheetData><autoFilter ref="A1:{chr(64+len(headers))}{final_row}"/></worksheet>'


def write_xlsx(snapshot, destination):
    all_sections = sections(snapshot) + [("原始证据", ("区段", "分片", "JSON"), evidence_rows(snapshot))]
    widths = ((30, 72), (10, 25, 30, 16, 29, 29, 70), (28, 20, 15, 29, 62, 16),
              (36, 24, 29, 72), (32, 20, 27, 16, 29, 70), (24, 22, 21, 44, 44, 70), (24, 12, 90))
    sheet_tags, overrides, relations = [], [], []
    with ZipFile(destination, "w", ZIP_DEFLATED, compresslevel=5) as book:
        for index, ((name, headers, rows), sheet_widths) in enumerate(zip(all_sections, widths, strict=True), start=1):
            part = f"worksheets/sheet{index}.xml"
            with book.open(f"xl/{part}", "w") as stream:
                for block in worksheet_rows(headers, rows, sheet_widths):
                    stream.write(block.encode("utf-8"))
            sheet_tags.append(f'<sheet name="{name}" sheetId="{index}" r:id="rId{index}"/>')
            overrides.append(f'<Override PartName="/xl/{part}" ContentType='
                             '"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>')
            relations.append(f'<Relationship Id="rId{index}" Type="{DOCUMENT_RELS}/worksheet" Target="{part}"/>')
        relations.append(f'<Relationship Id="rIdStyles" Type="{DOCUMENT_RELS}/styles" Target="styles.xml"/>')
        book.writestr("[Content_Types].xml", f'{XML_START}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                      '<Default Extension="xml" ContentType="application/xml"/>'
                      '<Override PartName="/xl/workbook.xml" ContentType='
                      '"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
                      '<Override PartName="/xl/styles.xml" ContentType='
                      '"application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
                      f'{"".join(overrides)}</Types>')
        book.writestr("_rels/.rels", f'{XML_START}<Relationships xmlns="{PACKAGE_RELS}">'
                      f'<Relationship Id="rId1" Type="{DOCUMENT_RELS}/officeDocument" Target="xl/workbook.xml"/>'
                      '</Relationships>')
        book.writestr("xl/_rels/workbook.xml.rels", f'{XML_START}<Relationships xmlns="{PACKAGE_RELS}">'
                      f'{"".join(relations)}</Relationships>')
        book.writestr("xl/workbook.xml", f'{XML_START}<workbook xmlns="{SPREADSHEET}" xmlns:r="{DOCUMENT_RELS}">'
                      f'<bookViews><workbookView/></bookViews><sheets>{"".join(sheet_tags)}</sheets></workbook>')
        book.writestr("xl/styles.xml", workbook_styles())


def write_docx(snapshot, destination):
    from docx import Document
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Cm, Pt, RGBColor

    doc = Document()
    summary = snapshot["summary"]
    title = plain_xml(summary.get("name"))
    doc.core_properties.title = title or "测试运行报告"
    doc.core_properties.subject = "VTSuite 测试运行归档"
    section = doc.sections[0]
    section.top_margin, section.bottom_margin = Cm(2.0), Cm(1.8)
    section.left_margin = section.right_margin = Cm(2.0)
    for style_name, font_name, points, color in (
        ("Normal", "宋体", 10.5, "233746"), ("Title", "等线", 26, "183247"),
        ("Heading 1", "等线", 16, "183247"), ("Heading 2", "等线", 12, "28465E"),
    ):
        style = doc.styles[style_name]
        style.font.name = font_name
        style.font.size = Pt(points)
        style.font.color.rgb = RGBColor.from_string(color)
        style.element.get_or_add_rPr().rFonts.set(qn("w:eastAsia"), font_name)
    header = section.header.paragraphs[0]
    header.text = "VTSuite  /  测试运行档案"
    footer = section.footer.paragraphs[0]
    footer.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    footer.add_run("第 ")
    field = OxmlElement("w:fldSimple")
    field.set(qn("w:instr"), "PAGE")
    footer._p.append(field)
    footer.add_run(" 页")
    doc.add_heading("测试运行报告", 0)
    if title:
        doc.add_heading(title, 2)

    def compact(value):
        value = plain_xml(value)
        return value if len(value) <= 360 else value[:360] + "…（完整内容见归档明细）"

    def table(headers, rows):
        if not rows:
            doc.add_paragraph("无记录")
            return
        target = doc.add_table(rows=1, cols=len(headers))
        target.style = "Table Grid"
        header_properties = target.rows[0]._tr.get_or_add_trPr()
        header_properties.append(OxmlElement("w:tblHeader"))
        for cell, label in zip(target.rows[0].cells, headers, strict=True):
            shading = OxmlElement("w:shd")
            shading.set(qn("w:fill"), "DBE7EF")
            cell._tc.get_or_add_tcPr().append(shading)
            run = cell.paragraphs[0].add_run(label)
            run.bold = True
        for row in rows:
            for cell, value in zip(target.add_row().cells, row, strict=True):
                cell.text = compact(value)

    for label, headers, data in sections(snapshot):
        doc.add_heading(label, 1)
        if label == "步骤明细":
            indices = (0, 2, 3, 6)
            table(tuple(headers[i] for i in indices), [tuple(row[i] or (row[1] if i == 2 else "") for i in indices)
                                                      for row in data])
        elif label == "固化指令":
            indices = (0, 1, 2, 5)
            table(tuple(headers[i] for i in indices), [tuple(row[i] for i in indices) for row in data])
        elif label in {"异常记录", "过程监视"}:
            indices = (1, 2, 3, 4, 5)
            table(tuple(headers[i] for i in indices), [tuple(row[i] for i in indices) for row in data])
        else:
            table(headers, data)
    doc.save(destination)


def local_path(value):
    # Qt has long-path support on Windows. The private Python must also be able
    # to open files below a deeply nested user model when the OS option is off.
    if os.name == "nt":
        absolute = os.path.abspath(value)
        if absolute.startswith("\\\\?\\"):
            return Path(absolute)
        if absolute.startswith("\\\\"):
            return Path("\\\\?\\UNC\\" + absolute[2:])
        return Path("\\\\?\\" + absolute)
    return Path(value)


def main():
    _, kind, source, destination = sys.argv
    with local_path(source).open(encoding="utf-8") as stream:
        snapshot = json.load(stream)
    {"csv": write_csv, "xlsx": write_xlsx, "docx": write_docx}[kind](snapshot, local_path(destination))


if __name__ == "__main__":
    main()
