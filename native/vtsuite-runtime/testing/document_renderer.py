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
REPORT_VERDICTS = {
    "PASS": "通过", "FAIL": "失败", "INCOMPLETE": "未完成", "NOT_RUN": "未执行",
    "SKIPPED_BY_SELECTION": "未选择", "SKIPPED": "已跳过", "INFO": "信息",
}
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
                snapshot = pick(command, "interface_snapshot", "interfaceSnapshot")
                if isinstance(snapshot, dict):
                    name = snapshot.get("interfaceName") or snapshot.get("endpointName") or "已固化接口"
                    address = ":".join(str(snapshot[k]) for k in ("host", "port") if snapshot.get(k))
                    interface = " · ".join(filter(None, (str(name), address)))
                else:
                    interface = "未记录接口"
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
        status = pick(row, "status", "state", "verdict")
        started = pick(row, "startedAtUtc", "startedUtc", "startedAt")
        if status == "NOT_RUN" and started and summary.get("status") in ("STOPPED", "ABORTED"):
            status = "已停止" if summary["status"] == "STOPPED" else "已中止"
        elif status == "SKIPPED_BY_FLOW":
            status = "已跳过"
        elif status in ("NOT_RUN", "SKIPPED_BY_SELECTION", "SKIPPED"):
            status = REPORT_VERDICTS[status]
        step_rows.append((pick(row, "sequence", "index", "position") or index, step_id,
                          pick(row, "name", "stepName", "step_name", "title") or names.get(step_id, ""),
                          status, started,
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
    write_workbook(all_sections, widths, destination)


def write_workbook(all_sections, widths, destination):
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


def write_delivery(plan, destination):
    from docx import Document
    from docx.enum.table import WD_TABLE_ALIGNMENT
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Cm, Pt, RGBColor

    doc = Document()
    title = plain_xml(plan.get("name")) or "测试细则"
    doc.core_properties.title = title
    section = doc.sections[0]
    section.page_width, section.page_height = Cm(21), Cm(29.7)
    section.left_margin = section.right_margin = Cm(2)
    section.top_margin = section.bottom_margin = Cm(1.9)
    for key, size, color in (("Normal", 10.5, "233746"), ("Title", 23, "163650"),
                             ("Heading 1", 15, "205175"), ("Heading 2", 12, "22536E")):
        style = doc.styles[key]
        style.font.name = "Calibri"
        style.font.size = Pt(size)
        style.font.color.rgb = RGBColor.from_string(color)
        style.element.get_or_add_rPr().rFonts.set(qn("w:eastAsia"), "微软雅黑")
    section.header.paragraphs[0].text = "VTSuite     /     测试细则"
    footer = section.footer.paragraphs[0]
    footer.alignment = 2
    footer.add_run("第 ")
    field = OxmlElement("w:fldSimple")
    field.set(qn("w:instr"), "PAGE")
    footer._p.append(field)
    footer.add_run(" 页")
    steps = records(plan, "steps")
    revision = plan["publication"]["publication_revision"]
    doc.add_heading(title, 0)
    doc.add_paragraph(f"第 {revision} 版    ·    {len(steps)} 个步骤    ·    " + plain_xml(plan.get("specification_id")))
    if plan.get("description"):
        doc.add_paragraph(plain_xml(plan["description"]))
    kinds = {"COMMAND": "发令", "CONDITIONAL_SINGLE": "单选分支", "VERDICT": "判读", "TEXT": "说明",
             "CALL": "引用细则", "JUMP": "跳转"}
    for number, step in enumerate(steps, 1):
        label = plain_xml(step.get("step_name") or step.get("step_id"))
        doc.add_heading(f"{number:02d}    {label}", level=1)
        kind = step.get("step_kind", "")
        info = step["business_presentation"]
        details = [kinds.get(kind, kind), info["dispatch"]]
        if step.get("require_manual_confirm"):
            details.append("人工确认")
        if step.get("establishes_anchor"):
            details.append("建立时间基准 " + step["establishes_anchor"])
        doc.add_paragraph("    ·    ".join(filter(None, details)))
        if step.get("description"):
            doc.add_paragraph(plain_xml(step["description"]))
        def rules(group):
            for key, caption in (("conditions", "触发条件"), ("expectations", "判读要求")):
                if group.get(key):
                    doc.add_paragraph(caption + "    " + plain_xml("，".join(group[key])))
        rules(info)
        for branch in info.get("branches", []):
            doc.add_heading("分支    " + plain_xml(branch["name"]), level=2)
            rules(branch)
        if step.get("target_step_id"):
            doc.add_paragraph("跳转目标    " + plain_xml(step["target_step_id"]))
        commands = info["published_bins"]
        if not commands:
            continue
        table = doc.add_table(rows=0, cols=2)
        table.alignment = WD_TABLE_ALIGNMENT.CENTER
        table.autofit = False
        table.columns[0].width, table.columns[1].width = Cm(3.3), Cm(13.7)
        def row(caption, value):
            cells = table.add_row().cells
            for i, content in enumerate((caption, value)):
                cells[i].width = Cm(3.3 if i == 0 else 13.7)
                cells[i].text = plain_xml(content)
                cells[i].paragraphs[0].paragraph_format.space_after = Pt(3)
                shade = OxmlElement("w:shd")
                shade.set(qn("w:fill"), "E1EDF4" if i == 0 else "F4F8FA")
                cells[i]._tc.get_or_add_tcPr().append(shade)
        for cmd in commands:
            route = cmd.get("interface_snapshot") or {}
            row("指令", "  ".join(str(x) for x in (cmd.get("command_id"), cmd.get("command_name")) if x))
            if cmd.get("branch_id"):
                row("分支", cmd["branch_id"])
            row("BIN 文件", cmd["file"] + "    " + str(cmd["size"]) + " 字节")
            row("发送接口", f"{route.get('interfaceName', '')}    {route.get('host', '')}:{route.get('port', '')}")
            fmt = route.get("standardEnvelope") if route.get("wrapStandard") and cmd.get("binary_payload_semantics") != "full_datagram" else "raw"
            row("封装", {"sunwise_control": "主控 EB90", "zlq_eb90": "闭环注入（旧 ZLQ）", "dms_eb90": "DMS EB90",
                         "eb65": "标准前缀", "raw": "直发"}.get(fmt, fmt or "标准前缀") + "    " + str(cmd.get("datagram_count", 1)) + " 帧")
            meta = cmd.get("bin_metadata") or {}
            control = meta.get("vtcControlOverride") or meta.get("vtcControl") or route.get("controlDefaults")
            if fmt == "sunwise_control" and control:
                row("主控参数", f"功能号 {control.get('function_id')}    接口号 {control.get('interface_id')}    部件号 {control.get('unit_id')}")
    doc.save(str(destination))


def main():
    _, kind, source, destination = sys.argv
    with local_path(source).open(encoding="utf-8") as stream:
        snapshot = json.load(stream)
    if kind == "report":
        render_report(snapshot, local_path(source).parent, local_path(destination))
    else:
        {"csv": write_csv, "xlsx": write_xlsx, "docx": write_docx, "delivery": write_delivery}[kind](snapshot, local_path(destination))


def result_counts(items):
    from collections import Counter
    values = Counter(row["verdict"] for row in items if not row.get("plotOnly"))
    total = values["PASS"] + values["FAIL"]
    return (*(values[key] for key in REPORT_VERDICTS),
            f'{values["PASS"] / total:.2%}' if total else "—")


def chapter_notes(report, run):
    """Keep the author's line breaks, with common notes only once per chapter."""
    lines, seen = [], set()
    for source in (report.get("notes"), run.get("notes")):
        for line in text(source).strip().splitlines():
            key = line.strip()
            if key and key in seen:
                continue
            lines.append(line)
            seen.add(key)
    return "\n".join(lines).strip()


def report_category(run, item):
    if (text(item.get("ruleId")).strip() or run["kind"] == "monitoring"
            or text(item.get("id")).startswith("monitor-")):
        return "过程判读"
    return "测试步骤"


def report_figures(item):
    if not item.get("png"):
        return
    title = (item.get("options") or {}).get("title") or item["name"]
    yield int(item["png"]), title, item.get("caption")
    for figure in item.get("extraFigures") or []:
        yield int(figure["png"]), figure.get("title") or title, figure.get("caption")


def report_xlsx(report, path):
    runs = report["runs"]
    summary = [(r["name"], r["runId"], r["status"], *result_counts(r["items"]),
                r.get("startedAtUtc"), r.get("finishedAtUtc"), r.get("databasePath"), r.get("evidenceSha256"),
                chapter_notes(report, r)) for r in runs]
    details = ((r["name"], r["runId"], i["id"], i["name"], i["actual"], REPORT_VERDICTS[i["verdict"]],
                i.get("startNs"), i.get("endNs"), i.get("warning"), "是" if i["selected"] else "否",
                report_category(r, i), i.get("ruleGroup"), i.get("phaseName"))
               for r in runs for i in r["items"] if not i.get("plotOnly"))
    anomalies = ((r["name"], r["runId"], note) for r in runs for note in r.get("anomalies", []))
    write_workbook([
        ("运行汇总", ("名称", "运行编号", "状态", *REPORT_VERDICTS.values(), "通过率",
                    "开始时间 UTC", "结束时间 UTC", "数据库", "证据 SHA-256", "备注"), summary),
        ("判读明细", ("名称", "运行编号", "判读编号", "判读项", "测试结果", "结论",
                    "起始时间 ns", "结束时间 ns", "数据提示", "纳入报告", "类别", "判读分组", "所属阶段"), details),
        ("异常记录", ("名称", "运行编号", "异常内容"), anomalies)
    ], ((28, 36, 16, 10, 10, 10, 10, 10, 10, 10, 12, 28, 28, 60, 68, 50),
        (26, 36, 26, 30, 52, 17, 25, 25, 45, 12, 14, 30, 28), (26, 36, 72)), path)


def check_package(path):
    with ZipFile(path) as doc:
        names = doc.namelist()
        if ("word/document.xml" not in names or len(names) != len(set(names))
                or any(n.lower().startswith("_xmlsignatures/") or n.lower().endswith("vbaproject.bin") for n in names)
                or sum(entry.file_size for entry in doc.infolist()) > 512 * 1024 * 1024):
            raise ValueError("不支持签名、宏、过大或损坏的文档。")
        if doc.testzip():
            raise ValueError("文档压缩包校验失败。")


def preserve_original(original, rendered, destination):
    """Keep all unrelated package parts unchanged, including user-defined styles and headers."""
    with ZipFile(original) as old, ZipFile(rendered) as new, ZipFile(destination, "w", ZIP_DEFLATED) as output:
        changed = {"word/document.xml", "word/_rels/document.xml.rels", "[Content_Types].xml"}
        for entry in old.namelist():
            output.writestr(entry, (new if entry in changed and entry in new.namelist() else old).read(entry))
        for entry in set(new.namelist()) - set(old.namelist()):
            output.writestr(entry, new.read(entry))


def render_report(report, inputs, destination):
    from collections import Counter
    from copy import deepcopy
    from math import ceil
    import unicodedata
    from datetime import datetime, timezone, timedelta
    from docx import Document
    from docx.enum.section import WD_ORIENT
    from docx.enum.table import WD_ALIGN_VERTICAL, WD_TABLE_ALIGNMENT
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Cm, Pt, RGBColor

    runs = report["runs"]
    appending = bool(report.get("append"))
    labels = REPORT_VERDICTS
    original = destination.with_name("original.docx")
    if appending:
        check_package(original)
    doc = Document(str(original) if appending else None)
    section = doc.sections[-1]
    title = report.get("title") or (runs[0]["name"] if len(runs) == 1 else "多工况测试报告")

    def apply_fonts(run, size=10.0, color="000000", bold=False):
        run.bold = bold
        run.font.name = "Times New Roman"
        run.font.size = Pt(size)
        run.font.color.rgb = RGBColor.from_string(color)
        r_pr = run._element.get_or_add_rPr()
        r_fonts = r_pr.get_or_add_rFonts()
        r_fonts.set(qn("w:ascii"), "Times New Roman")
        r_fonts.set(qn("w:hAnsi"), "Times New Roman")
        r_fonts.set(qn("w:cs"), "Times New Roman")
        r_fonts.set(qn("w:eastAsia"), "宋体")

    if not appending:
        doc.core_properties.title = plain_xml(title)[:255]
        section.orientation = WD_ORIENT.LANDSCAPE
        section.page_width, section.page_height = Cm(29.7), Cm(21.0)
        section.top_margin, section.bottom_margin = Cm(1.8), Cm(1.8)
        section.left_margin = section.right_margin = Cm(1.8)
        normal = doc.styles["Normal"]
        normal.font.name = "Times New Roman"
        normal.font.size = Pt(10.5)
        normal.font.color.rgb = RGBColor.from_string("000000")
        n_fonts = normal.element.get_or_add_rPr().get_or_add_rFonts()
        n_fonts.set(qn("w:ascii"), "Times New Roman")
        n_fonts.set(qn("w:hAnsi"), "Times New Roman")
        n_fonts.set(qn("w:cs"), "Times New Roman")
        n_fonts.set(qn("w:eastAsia"), "宋体")
        head = section.header.paragraphs[0]
        head.alignment = WD_ALIGN_PARAGRAPH.RIGHT
        apply_fonts(head.add_run("VTSuite  /  测试报告"), 9, "595959")
        footer = section.footer.paragraphs[0]
        footer.alignment = WD_ALIGN_PARAGRAPH.RIGHT
        apply_fonts(footer.add_run("第 "), 9, "595959")
        field = OxmlElement("w:fldSimple")
        field.set(qn("w:instr"), "PAGE")
        footer._p.append(field)
        apply_fonts(footer.add_run(" 页"), 9, "595959")

    content_width = (section.page_width or Cm(29.7)) - (section.left_margin or Cm(1.8)) - (section.right_margin or Cm(1.8))
    # Each plot page uses the paper size of the document, with its long side
    # horizontal. Keep the record table and pre-existing sections unchanged.
    paper = sorted((section.page_width or Cm(29.7), section.page_height or Cm(21)))
    table_layout = deepcopy(section._sectPr)

    def next_section():
        target = doc.add_section()
        # Word puts the section break in an extra paragraph after a table.
        # Don't let the template's paragraph spacing create a blank page.
        fmt = doc.paragraphs[-1].paragraph_format
        fmt.space_before = fmt.space_after = Pt(0)
        fmt.line_spacing = Pt(1)
        fmt.keep_with_next = fmt.page_break_before = False
        return target

    def use_plot_page(target):
        target.orientation = WD_ORIENT.LANDSCAPE
        target.page_height, target.page_width = paper
        target.left_margin = target.right_margin = Cm(1.2)
        target.top_margin = target.bottom_margin = Cm(1.25)
        target.header_distance = target.footer_distance = Cm(0.6)
        target.gutter = 0
        # Column layout, a fixed text grid and chapter numbering restarts
        # from an appended document must not constrain the new figures.
        for tag in ("cols", "docGrid", "pgNumType", "titlePg"):
            node = target._sectPr.find(qn("w:" + tag))
            if node is not None:
                target._sectPr.remove(node)

    def restore_table_page():
        target = next_section()
        # Headers and footers stay linked through the new sections.
        props = target._sectPr
        props.clear()
        for node in table_layout:
            if node.tag not in {qn("w:" + tag) for tag in
                                ("type", "headerReference", "footerReference", "pgNumType")}:
                props.append(deepcopy(node))

    plot_width = paper[1] - Cm(2.4)
    plot_height = paper[0] - Cm(2.5)

    def text_lines(value, size):
        # Reserve extra lines only for labels and captions that can wrap.
        capacity = max(1, plot_width / Pt(size) - 4)
        return sum(max(1, ceil(sum(1 if unicodedata.east_asian_width(c) in "WF" else .58
                                   for c in line) / capacity)) for line in value.split("\n"))

    def plot_paragraph(value, heading=False, new_page=False):
        line = add_line(value, size=10.5 if heading else 9.5,
                        color="000000" if heading else "4B6275", bold=heading,
                        new_page=new_page, keep=heading, align=WD_ALIGN_PARAGRAPH.CENTER, after=0)
        fmt = line.paragraph_format
        fmt.keep_together = True
        fmt.left_indent = fmt.right_indent = fmt.first_line_indent = Pt(0)
        fmt.line_spacing = Pt(16 if heading else 14)

    def stamp(value):
        if not value:
            return "—"
        try:
            instant = datetime.fromisoformat(value)
            if instant.tzinfo:
                instant = instant.astimezone(timezone(timedelta(hours=8)))
            return instant.strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
        except ValueError:
            return value

    def period_text(run):
        start = stamp(run.get("startedAtUtc"))
        end = stamp(run.get("finishedAtUtc"))
        if start == "—" and end == "—":
            return "—"
        if end == "—":
            return start
        if start == "—":
            return end
        if start[:10] == end[:10]:
            return f"{start} 至 {end[11:]}"
        return f"{start} 至 {end}"

    def add_line(value, size=10.5, color="000000", bold=False, new_page=False, keep=False, align=None, after=4, before=0):
        p = doc.add_paragraph()
        fmt = p.paragraph_format
        fmt.page_break_before = new_page
        fmt.keep_with_next = keep
        fmt.space_before = Pt(before)
        fmt.space_after = Pt(after)
        fmt.line_spacing = 1.2
        if align is not None:
            p.alignment = align
        apply_fonts(p.add_run(plain_xml(value)), size, color, bold)
        return p

    def configure_table(tbl, col_twips):
        tbl.alignment = WD_TABLE_ALIGNMENT.CENTER
        tbl.autofit = False
        tbl_pr = tbl._tbl.tblPr
        tbl_w = tbl_pr.find(qn("w:tblW"))
        if tbl_w is None:
            tbl_w = OxmlElement("w:tblW")
            tbl_pr.append(tbl_w)
        tbl_w.set(qn("w:w"), str(sum(col_twips)))
        tbl_w.set(qn("w:type"), "dxa")
        layout = tbl_pr.find(qn("w:tblLayout"))
        if layout is None:
            layout = OxmlElement("w:tblLayout")
            tbl_pr.append(layout)
        layout.set(qn("w:type"), "fixed")

        borders = tbl_pr.find(qn("w:tblBorders"))
        if borders is not None:
            tbl_pr.remove(borders)
        borders = OxmlElement("w:tblBorders")
        for side in ("top", "left", "bottom", "right", "insideH", "insideV"):
            el = OxmlElement(f"w:{side}")
            el.set(qn("w:val"), "single")
            el.set(qn("w:sz"), "4")
            el.set(qn("w:space"), "0")
            el.set(qn("w:color"), "000000")
            borders.append(el)
        tbl_pr.append(borders)

        mar = tbl_pr.find(qn("w:tblCellMar"))
        if mar is not None:
            tbl_pr.remove(mar)
        mar = OxmlElement("w:tblCellMar")
        for side, val in (("top", "80"), ("bottom", "80"), ("left", "110"), ("right", "110")):
            el = OxmlElement(f"w:{side}")
            el.set(qn("w:w"), val)
            el.set(qn("w:type"), "dxa")
            mar.append(el)
        tbl_pr.append(mar)

        grid = tbl._tbl.tblGrid
        for child in list(grid):
            grid.remove(child)
        for w in col_twips:
            col = OxmlElement("w:gridCol")
            col.set(qn("w:w"), str(w))
            grid.append(col)

    def prepare_cell(row, start, end, col_twips, shade=None, cant_split=True):
        if cant_split:
            tr_pr = row._tr.get_or_add_trPr()
            if tr_pr.find(qn("w:cantSplit")) is None:
                tr_pr.append(OxmlElement("w:cantSplit"))
        cell = row.cells[start]
        if end > start:
            cell.merge(row.cells[end])
        cell.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
        tc_pr = cell._tc.get_or_add_tcPr()
        tc_w = tc_pr.find(qn("w:tcW"))
        if tc_w is None:
            tc_w = OxmlElement("w:tcW")
            tc_pr.append(tc_w)
        tc_w.set(qn("w:w"), str(sum(col_twips[start:end + 1])))
        tc_w.set(qn("w:type"), "dxa")
        tc_borders = tc_pr.find(qn("w:tcBorders"))
        if tc_borders is not None:
            tc_pr.remove(tc_borders)
        tc_borders = OxmlElement("w:tcBorders")
        for side in ("top", "left", "bottom", "right"):
            el = OxmlElement(f"w:{side}")
            el.set(qn("w:val"), "single")
            el.set(qn("w:sz"), "4")
            el.set(qn("w:space"), "0")
            el.set(qn("w:color"), "000000")
            tc_borders.append(el)
        tc_pr.append(tc_borders)
        if shade:
            shd = tc_pr.find(qn("w:shd"))
            if shd is None:
                shd = OxmlElement("w:shd")
                tc_pr.append(shd)
            shd.set(qn("w:val"), "clear")
            shd.set(qn("w:color"), "auto")
            shd.set(qn("w:fill"), shade)
        return cell

    def write_cell(cell, segments, align=WD_ALIGN_PARAGRAPH.LEFT, size=9.5, default_color="000000", bold=False, keep_next=False):
        p = cell.paragraphs[0]
        p.text = ""
        for idx, line_parts in enumerate(segments):
            target = p if idx == 0 else cell.add_paragraph()
            target.alignment = align
            fmt = target.paragraph_format
            fmt.space_before = Pt(1 if idx else 0)
            fmt.space_after = Pt(1 if idx + 1 < len(segments) else 0)
            fmt.line_spacing = 1.15
            if keep_next:
                fmt.keep_with_next = True
            if isinstance(line_parts, str):
                apply_fonts(target.add_run(plain_xml(line_parts)), size, default_color, bold)
            else:
                for text_val, part_size, part_color, part_bold in line_parts:
                    apply_fonts(target.add_run(plain_xml(text_val)), part_size, part_color, part_bold)

    verdict_display = {
        "PASS": ("正常", "116950", True),
        "FAIL": ("异常", "AE2828", True),
        "INCOMPLETE": ("未完成", "915F0B", True),
        "NOT_RUN": ("未执行", "4B6275", False),
        "SKIPPED_BY_SELECTION": ("未选择", "4B6275", False),
        "SKIPPED": ("已跳过", "4B6275", False),
        "INFO": ("正常", "116950", True),
    }

    total_twips = round(content_width / 635)
    weights = (6, 8, 8, 16, 6, 6, 18, 14, 18)
    col_twips = [round(total_twips * w / 100) for w in weights]
    col_twips[-1] += total_twips - sum(col_twips)

    def record_table(run, detail_items, notes):
        # Keep source order within each category, with independent row numbers.
        phase_names = {p["id"]: p["name"] for p in run.get("phases", [])}
        groups = {}
        for item in detail_items:
            key = (item.get("phaseId"), report_category(run, item))
            groups.setdefault(key, []).append(item)
        sections = []
        for phase in [None, *phase_names]:
            for kind in ("测试步骤", "过程判读"):
                rows = groups.pop((phase, kind), [])
                if rows:
                    sections.append(((phase_names[phase] + " · " if phase else "") + kind, rows))
        sections.extend((kind, rows) for (_, kind), rows in groups.items())
        if not sections:
            categories = {report_category(run, i) for i in run["items"] if not i.get("plotOnly")}
            sections = [(next(iter(categories)) if len(categories) == 1 else report_category(run, {}), [])]
        footer_base = 4 + len(sections) + max(len(detail_items), 1)
        tbl = doc.add_table(rows=footer_base + 3, cols=9)
        configure_table(tbl, col_twips)

        # Row 0: Table title
        write_cell(prepare_cell(tbl.rows[0], 0, 8, col_twips), ["测试用例执行结果记录表"], WD_ALIGN_PARAGRAPH.CENTER, 11, "000000", True)

        # Row 1: Case ID / Software version / Test platform (intentionally left blank per template)
        write_cell(prepare_cell(tbl.rows[1], 0, 1, col_twips, "D9D9D9"), ["用例编号"], WD_ALIGN_PARAGRAPH.CENTER, 10, "000000", True)
        write_cell(prepare_cell(tbl.rows[1], 2, 3, col_twips), [""], WD_ALIGN_PARAGRAPH.LEFT, 10)
        write_cell(prepare_cell(tbl.rows[1], 4, 5, col_twips, "D9D9D9"), ["应用软件版本"], WD_ALIGN_PARAGRAPH.CENTER, 10, "000000", True)
        write_cell(prepare_cell(tbl.rows[1], 6, 6, col_twips), [""], WD_ALIGN_PARAGRAPH.LEFT, 10)
        write_cell(prepare_cell(tbl.rows[1], 7, 7, col_twips, "D9D9D9"), ["测试平台"], WD_ALIGN_PARAGRAPH.CENTER, 10, "000000", True)
        write_cell(prepare_cell(tbl.rows[1], 8, 8, col_twips), [""], WD_ALIGN_PARAGRAPH.LEFT, 10)

        # Row 2: Tested function (intentionally left blank)
        write_cell(prepare_cell(tbl.rows[2], 0, 1, col_twips, "D9D9D9"), ["被测功能"], WD_ALIGN_PARAGRAPH.CENTER, 10, "000000", True)
        write_cell(prepare_cell(tbl.rows[2], 2, 8, col_twips), [""], WD_ALIGN_PARAGRAPH.LEFT, 10)

        # Initial settings are frozen with this publication.
        write_cell(prepare_cell(tbl.rows[3], 0, 1, col_twips, "D9D9D9"), ["设置初始状态"], WD_ALIGN_PARAGRAPH.CENTER, 10, "000000", True)
        write_cell(prepare_cell(tbl.rows[3], 2, 8, col_twips), [run.get("initialStateNote") or ""], WD_ALIGN_PARAGRAPH.LEFT, 9.5)

        cursor = 4
        for category, items in sections:
            process = category.endswith("过程判读")
            result = "判读结果" if process else "测试结果"
            columns = ((0, 0, "序号"), (1, 2, "判读分组" if process else "触发条件"),
                       (3, 4, category), (5, 7, result), (8, 8, result + "说明"))
            header = tbl.rows[cursor]
            cursor += 1
            if len(sections) == 1:
                header._tr.get_or_add_trPr().append(OxmlElement("w:tblHeader"))
            for start, end, label in columns:
                write_cell(prepare_cell(header, start, end, col_twips, "D9D9D9"), [label],
                           WD_ALIGN_PARAGRAPH.CENTER, 10, "000000", True, keep_next=True)
            for idx, item in enumerate(items):
                row = tbl.rows[cursor]
                cursor += 1
                row_shade = "FDECEC" if item["verdict"] == "FAIL" else None
                write_cell(prepare_cell(row, 0, 0, col_twips, row_shade), [str(idx + 1)], WD_ALIGN_PARAGRAPH.CENTER, 9.5)
                context = item.get("ruleGroup" if process else "trigger")
                write_cell(prepare_cell(row, 1, 2, col_twips, row_shade), [context or "—"], WD_ALIGN_PARAGRAPH.LEFT, 9.5)
                write_cell(prepare_cell(row, 3, 4, col_twips, row_shade), [item["name"]], WD_ALIGN_PARAGRAPH.LEFT, 9.5)

                actual_items = item.get("actualItems")
                if isinstance(actual_items, list) and actual_items:
                    actual_parts = []
                    for part_idx, part in enumerate(actual_items):
                        if part_idx > 0:
                            actual_parts.append(("，", 9.5, "000000", False))
                        part_text = str(part.get("text") or "—")
                        if part.get("failed"):
                            actual_parts.append((part_text, 9.5, "AE2828", True))
                        else:
                            actual_parts.append((part_text, 9.5, "000000", False))
                    write_cell(prepare_cell(row, 5, 7, col_twips, row_shade),
                               [actual_parts], WD_ALIGN_PARAGRAPH.LEFT, 9.5)
                else:
                    write_cell(prepare_cell(row, 5, 7, col_twips, row_shade),
                               [item.get("actual") or "—"], WD_ALIGN_PARAGRAPH.LEFT, 9.5)

                status_text, status_color, status_bold = verdict_display.get(
                    item["verdict"], (labels.get(item["verdict"], str(item["verdict"])), "000000", False)
                )
                if process and item.get("processAlert") and item["verdict"] == "INFO":
                    status_text, status_color, status_bold = "曾异常", "915F0B", True
                note_parts = []
                if item.get("png"):
                    extra = item.get("extraFigures")
                    end = f'–{extra[-1]["png"]}' if extra else ""
                    note_parts.append(f'曲线见图 {item["png"]}{end}')
                if item.get("warning"):
                    note_parts.append(item["warning"])
                if item.get("caption") and not item.get("png"):
                    note_parts.append(item["caption"])
                status_lines = [[(status_text, 9.5, status_color, status_bold)]]
                for extra in note_parts:
                    status_lines.append([(extra, 9.0, "4B6275", False)])
                status_align = WD_ALIGN_PARAGRAPH.LEFT if note_parts else WD_ALIGN_PARAGRAPH.CENTER
                write_cell(prepare_cell(row, 8, 8, col_twips, row_shade), status_lines, status_align, 9.5)
        if not detail_items:
            row = tbl.rows[cursor]
            write_cell(prepare_cell(row, 0, 0, col_twips), ["—"], WD_ALIGN_PARAGRAPH.CENTER, 9.5)
            write_cell(prepare_cell(row, 1, 2, col_twips), ["—"], WD_ALIGN_PARAGRAPH.CENTER, 9.5)
            write_cell(prepare_cell(row, 3, 4, col_twips), ["无明细记录"], WD_ALIGN_PARAGRAPH.LEFT, 9.5, "4B6275")
            write_cell(prepare_cell(row, 5, 7, col_twips), ["—"], WD_ALIGN_PARAGRAPH.LEFT, 9.5)
            write_cell(prepare_cell(row, 8, 8, col_twips), ["—"], WD_ALIGN_PARAGRAPH.CENTER, 9.5)

        # Footer rows: 测试结论, 测试日期, 测试人员
        counts = Counter(item["verdict"] for item in run["items"] if not item.get("plotOnly"))
        pass_count, fail_count, incomplete_count = counts["PASS"], counts["FAIL"], counts["INCOMPLETE"]
        eval_total = pass_count + fail_count
        pass_rate = f"{pass_count / eval_total:.2%}" if eval_total else "—"
        if run.get("status") in ("STOPPED", "ABORTED", "ERROR"):
            stop_reason = "人工停止" if run["status"] == "STOPPED" else "异常中断"
            conclusion = f"未完成（{stop_reason}，失败 {fail_count} 项，未完成 {incomplete_count} 项）"
            conclusion_color, conclusion_bold = "915F0B", True
        elif fail_count > 0 or run.get("anomalies") or run.get("status") == "FAIL":
            conclusion = f"异常（通过 {pass_count}/{eval_total} 项，失败 {fail_count} 项，通过率 {pass_rate}）" if eval_total else "异常"
            conclusion_color, conclusion_bold = "AE2828", True
        elif incomplete_count > 0 or run.get("status") == "INCOMPLETE":
            conclusion = (f"未完成（通过 {pass_count}/{eval_total} 项，未完成 {incomplete_count} 项，通过率 {pass_rate}）"
                          if eval_total else f"未完成（未完成 {incomplete_count} 项）")
            conclusion_color, conclusion_bold = "915F0B", True
        elif eval_total > 0:
            conclusion = f"正常（通过 {pass_count}/{eval_total} 项，通过率 {pass_rate}）"
            conclusion_color, conclusion_bold = "116950", True
        else:
            conclusion = f'正常（共 {sum(counts.values())} 项记录）' if run["items"] else "正常"
            conclusion_color, conclusion_bold = "116950", True

        conclusion_lines = [[(conclusion, 9.5, conclusion_color, conclusion_bold)]]
        if run.get("anomalies"):
            conclusion_lines.append([("异常说明：" + "；".join(run["anomalies"]), 9.0, "903636", False)])
        if notes:
            conclusion_lines.append([("备注：" + notes, 9.0, "4B6275", False)])

        write_cell(prepare_cell(tbl.rows[footer_base], 0, 1, col_twips, "D9D9D9"), ["测试结论"], WD_ALIGN_PARAGRAPH.CENTER, 10, "000000", True, keep_next=True)
        write_cell(prepare_cell(tbl.rows[footer_base], 2, 8, col_twips), conclusion_lines, WD_ALIGN_PARAGRAPH.LEFT, 9.5, keep_next=True)

        write_cell(prepare_cell(tbl.rows[footer_base + 1], 0, 1, col_twips, "D9D9D9"), ["测试日期"], WD_ALIGN_PARAGRAPH.CENTER, 10, "000000", True, keep_next=True)
        write_cell(prepare_cell(tbl.rows[footer_base + 1], 2, 8, col_twips), [period_text(run)], WD_ALIGN_PARAGRAPH.LEFT, 9.5, keep_next=True)

        write_cell(prepare_cell(tbl.rows[footer_base + 2], 0, 1, col_twips, "D9D9D9"), ["测试人员"], WD_ALIGN_PARAGRAPH.CENTER, 10, "000000", True)
        write_cell(prepare_cell(tbl.rows[footer_base + 2], 2, 8, col_twips), [""], WD_ALIGN_PARAGRAPH.LEFT, 9.5)

    on_plot_page = False
    for chapter, run in enumerate(runs, 1):
        heading = f'{chapter}.  {run["name"]}' if len(runs) > 1 else run["name"]
        notes = chapter_notes(report, run)
        selected_items = [item for item in run["items"] if item["selected"]]
        detail_items = [item for item in selected_items if not item.get("plotOnly")]
        with_table = not run["items"] or any(not item.get("plotOnly") for item in run["items"])
        plotted = [(item, figure) for item in selected_items for figure in report_figures(item)]
        plots_only = bool(plotted) and not with_table
        new_page = chapter > 1 or appending
        if plots_only and not on_plot_page:
            use_plot_page(next_section() if new_page else section)
            new_page = False
        elif on_plot_page and not plots_only:
            restore_table_page()
            new_page = False
        on_plot_page = plots_only
        add_line(heading, size=14, color="000000", bold=True, new_page=new_page, keep=True, before=2, after=4)
        if run.get("phases"):
            add_line("阶段记录", bold=True, keep=True, before=4)
            states = {"COMPLETED":"已结束","NOT_RUN":"未进入","FAILED":"失败","SKIPPED":"跳过","STOPPED":"已停止","INCOMPLETE":"未完成"}
            for i, phase in enumerate(run["phases"], 1):
                duration = f'　{phase["durationMs"]/1000:g} s' if phase.get("durationMs") is not None else ""
                state = states.get(phase["status"], phase["status"])
                interval = period_text({"startedAtUtc": phase.get("enteredAtUtc"), "finishedAtUtc": phase.get("exitedAtUtc")})
                add_line(f'{i}. {phase["name"]}　{state}{duration}　{interval}', size=10, bold=True, keep=True)
                add_line(f'进入：{phase["enter"]}　结束：{phase["exit"]}', size=9.5, color="364F61")
                if phase.get("reason"):
                    add_line(phase["reason"], size=9.5, color="AE2828")
            if run.get("endDescription"):
                add_line("结束条件　"+run["endDescription"], size=10, after=6)
        if with_table:
            record_table(run, detail_items, notes)
        else:
            if run.get("status") in ("STOPPED", "ABORTED", "ERROR", "FAIL"):
                add_line("运行状态  " + run["status"], size=10, color="903636")
            for note in run.get("anomalies", []):
                add_line(note, size=10, color="903636")
            if notes:
                add_line("备注：" + notes, size=10, color="333333")
        for item in selected_items:
            if item.get("plotOnly") and (item.get("warning") or not item.get("png")):
                warning = item.get("warning") or "未获取曲线，请检查区间内的历史数据。"
                add_line(item["name"] + "  " + warning, size=10, color="915F0B", after=4)

        if plotted and not on_plot_page:
            use_plot_page(next_section())
            on_plot_page = True
        for position, (item, (index, label, caption)) in enumerate(plotted):
            image = inputs / f"{index}.png"
            with image.open("rb") as stream:
                if stream.read(8) != b"\x89PNG\r\n\x1a\n":
                    raise ValueError("曲线图像格式无效。")
            if not caption and not item.get("plotOnly"):
                caption = f'{item["actual"]} · {verdict_display.get(item["verdict"], (labels.get(item["verdict"], ""),))[0]}'
            title_line = f"图 {index}  {label}"
            if position == 0:
                title_line = "附图（遥测实测曲线）    " + title_line
            plot_paragraph(title_line, heading=True, new_page=position > 0)
            p = doc.add_paragraph()
            p.paragraph_format.keep_with_next = bool(caption)
            p.paragraph_format.keep_together = True
            fmt = p.paragraph_format
            fmt.left_indent = fmt.right_indent = fmt.first_line_indent = Pt(0)
            fmt.line_spacing = 1.0
            fmt.space_before = fmt.space_after = Pt(2)
            p.alignment = WD_ALIGN_PARAGRAPH.CENTER
            picture = p.add_run()
            picture.font.size = Pt(1)
            shape = picture.add_picture(str(image), width=plot_width)
            # Keep the original PNG and aspect ratio. All standard 1–4 panel
            # pictures fit at full width with a normal title and caption.
            reserved = 11 + 16 * text_lines(title_line, 10.5)
            if caption:
                reserved += 14 * text_lines(caption, 9.5)
            if plots_only and position == 0:
                reserved += 28 * text_lines(heading, 14)
                if notes:
                    reserved += 18 * text_lines(notes, 10)
            max_height = max(plot_height // 2, plot_height - Pt(reserved))
            if shape.height > max_height:
                shape.width = round(shape.width * max_height / shape.height)
                shape.height = max_height
            if caption:
                plot_paragraph(caption)

    if appending:
        rendered = destination.with_name("appended.docx")
        doc.save(str(rendered))
        preserve_original(original, rendered, destination)
    else:
        doc.save(str(destination))
    check_package(destination)
    Document(str(destination))
    if report.get("xlsx"):
        report_xlsx(report, destination.with_suffix(".xlsx"))


if __name__ == "__main__":
    main()
