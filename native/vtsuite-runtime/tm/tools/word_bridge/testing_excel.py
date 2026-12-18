"""Read legacy workbooks and write an offline, text-only DMS worksheet."""

import argparse
import json
import math
import posixpath
import re
import struct
import sys
import zipfile
from pathlib import Path

from lxml import etree


MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
OFFICE_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PACKAGE_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
TYPES = "http://schemas.openxmlformats.org/package/2006/content-types"
HEADERS = ("关键字", "测试工作程序内容及要求", "指令或参数", "判读要求", "标志", "期望执行时间", "超时时间")
MAX_ROWS = 10000
MAX_COLUMNS = 64
MAX_XML_BYTES = 64 * 1024 * 1024


def element(namespace, tag, namespace_aliases=None, **attributes):
    return etree.Element(f"{{{namespace}}}{tag}", nsmap={None: namespace, **(namespace_aliases or {})}, **attributes)


def subelement(node, namespace, tag, **attributes):
    return etree.SubElement(node, f"{{{namespace}}}{tag}", **attributes)


def xml(archive, name):
    if archive.getinfo(name).file_size > MAX_XML_BYTES:
        raise ValueError("工作簿 XML 超出大小限制")
    parser = etree.XMLParser(resolve_entities=False, no_network=True)
    return etree.fromstring(archive.read(name), parser=parser)


def column_index(address):
    letters = re.match(r"[A-Z]+", address)
    index = 0
    for letter in letters.group(0) if letters else "":
        index = index * 26 + ord(letter) - ord("A") + 1
    return index - 1


def cell_text(node):
    return "".join(node.xpath(".//m:t/text()", namespaces={"m": MAIN}))


def read_xlsx(path, preferred, *, row_limit=MAX_ROWS + 25):
    with zipfile.ZipFile(path) as archive:
        if sum(item.file_size for item in archive.infolist()) > 2 * MAX_XML_BYTES:
            raise ValueError("工作簿解压内容超出大小限制")
        workbook = xml(archive, "xl/workbook.xml")
        links = xml(archive, "xl/_rels/workbook.xml.rels")
        targets = {link.get("Id"): link.get("Target") for link in links if link.get("TargetMode") != "External"}
        sheets = workbook.findall(f".//{{{MAIN}}}sheet")
        if not sheets:
            raise ValueError("工作簿没有工作表")
        shared = []
        if "xl/sharedStrings.xml" in archive.namelist():
            shared = [cell_text(item) for item in xml(archive, "xl/sharedStrings.xml")]
        candidates = [sheet for sheet in sheets if sheet.get("name") == preferred] if preferred else sheets
        if not candidates:
            raise ValueError("找不到指定工作表")
        for sheet in candidates:
            target = targets[sheet.get(f"{{{OFFICE_REL}}}id")]
            document = posixpath.normpath(target.lstrip("/") if target.startswith("/") else posixpath.join("xl", target))
            if not document.startswith("xl/worksheets/"):
                raise ValueError("工作表路径无效")
            rows = []
            for row in xml(archive, document).findall(f".//{{{MAIN}}}row"):
                values = {}
                invalid = []
                for cell in row:
                    index = column_index(cell.get("r", ""))
                    if not 0 <= index < MAX_COLUMNS:
                        continue
                    kind = cell.get("t")
                    raw = cell.findtext(f"{{{MAIN}}}v", "")
                    formula = cell.find(f"{{{MAIN}}}f")
                    if formula is not None:
                        invalid.append(index)
                        raw = "=" + (formula.text or "")
                    elif kind == "s" and raw:
                        raw = shared[int(raw)]
                    elif kind == "inlineStr":
                        raw = cell_text(cell)
                    elif kind == "e":
                        invalid.append(index)
                    if raw:
                        values[index] = raw.strip()
                if values:
                    numbers = int(row.get("r", str(len(rows) + 1)))
                    rows.append({"number": numbers, "cells": [values.get(i, "") for i in range(max(values) + 1)],
                                 "invalid_columns": invalid})
                if len(rows) > row_limit:
                    raise ValueError(f"工作表超过 {row_limit} 行")
            if rows:
                yield sheet.get("name"), rows


def legacy_formulas(book, index):
    formulas = set()
    stream = book.mem
    offset = book._sh_abs_posn[index]
    while offset + 4 <= len(stream):
        code, size = struct.unpack_from("<HH", stream, offset)
        offset += 4
        if code == 0x000A:
            return formulas
        if offset + size > len(stream):
            break
        if code in (0x0006, 0x0206, 0x0406) and size >= 4:
            formulas.add(struct.unpack_from("<HH", stream, offset))
        offset += size
    raise ValueError("无法核对旧版工作表中的 Excel 公式")


def read_xls(path, preferred):
    import xlrd

    book = xlrd.open_workbook(path, on_demand=True)
    names = book.sheet_names()
    for name in [preferred] if preferred else names:
        formulas = legacy_formulas(book, names.index(name))
        sheet = book.sheet_by_name(name)
        rows = []
        for index in range(sheet.nrows):
            cells = []
            invalid = []
            for column, cell in enumerate(sheet.row(index)[:MAX_COLUMNS]):
                value = cell.value
                if (index, column) in formulas or cell.ctype == xlrd.XL_CELL_ERROR:
                    invalid.append(column)
                    value = "Excel 公式" if (index, column) in formulas else "Excel 错误单元格"
                if isinstance(value, float) and math.isfinite(value) and value.is_integer():
                    value = int(value)
                cells.append(str(value).strip())
            if any(cells):
                rows.append({"number": index + 1, "cells": cells, "invalid_columns": invalid})
            if len(rows) > MAX_ROWS + 25:
                raise ValueError("工作表超过 10000 个有效步骤")
        if rows:
            yield sheet.name, rows
        book.unload_sheet(name)


def export_xlsx(path, rows):
    write_workbook(path, [("测试细则", (16, 54, 25, 54, 12, 21, 17), [HEADERS, *rows], False)])


_INVALID_XML = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")


def _cell_xml(value, address, title):
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if isinstance(value, float) and not math.isfinite(value):
            raise ValueError(f"{title} {address} 不是有限数值")
        return f'<c r="{address}" t="n"><v>{value}</v></c>'
    text = str(value)
    if len(text) > 16383 and len(text.encode("utf-16-le")) > 65534:
        raise ValueError(f"{title} {address} 超出 Excel 单元格长度限制")
    if _INVALID_XML.search(text):
        raise ValueError(f"{title} {address} 包含无效 XML 字符")
    # Always use inlineStr, even for formula-like labels or leading zero IDs.
    escaped = text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\r", "&#13;")
    return f'<c r="{address}" t="inlineStr"><is><t xml:space="preserve">{escaped}</t></is></c>'


def _write_sheet(archive, target, data, title, widths, rows, filtered):
    """Stream rows into the ZIP member, keeping only the tiny sheet header as DOM."""
    subelement(data, MAIN, "sheetData")
    header = etree.tostring(data, encoding="utf-8", xml_declaration=True)
    prefix, marker, suffix = header.partition(b"<sheetData/>")
    if not marker:
        raise ValueError("无法生成工作表头")
    with archive.open("xl/" + target, "w") as member:
        member.write(prefix + b"<sheetData>")
        lines = []
        index = 0
        for index, values in enumerate(rows, 1):
            cells = "".join(_cell_xml(value, f"{chr(65 + column)}{index}", title)
                            for column, value in enumerate(values) if value is not None and value != "")
            lines.append(f'<row r="{index}">{cells}</row>')
            if len(lines) >= 128:
                member.write("".join(lines).encode("utf-8"))
                lines.clear()
        member.write("".join(lines).encode("utf-8"))
        member.write(b"</sheetData>")
        if filtered and index and 0 < len(widths) <= 26:
            member.write(f'<autoFilter ref="A1:{chr(64 + len(widths))}{index}"/>'.encode("ascii"))
        member.write(suffix)


def write_workbook(path, sheets, *, filter_headers=False):
    """Write text safely, including strings beginning with Excel operators."""
    types = element(TYPES, "Types")
    subelement(types, TYPES, "Default", Extension="rels", ContentType="application/vnd.openxmlformats-package.relationships+xml")
    subelement(types, TYPES, "Default", Extension="xml", ContentType="application/xml")
    subelement(types, TYPES, "Override", PartName="/xl/workbook.xml", ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml")
    root_links = element(PACKAGE_REL, "Relationships")
    subelement(root_links, PACKAGE_REL, "Relationship", Id="rId1", Type=f"{OFFICE_REL}/officeDocument", Target="xl/workbook.xml")
    workbook = element(MAIN, "workbook", {"r": OFFICE_REL})
    sheet_list = subelement(workbook, MAIN, "sheets")
    links = element(PACKAGE_REL, "Relationships")
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=3) as archive:
        for number, (title, widths, rows, hidden) in enumerate(sheets, 1):
            target = f"worksheets/sheet{number}.xml"
            subelement(types, TYPES, "Override", PartName="/xl/" + target, ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml")
            sheet = subelement(sheet_list, MAIN, "sheet", name=title, sheetId=str(number))
            if hidden:
                sheet.set("state", "hidden")
            sheet.set(f"{{{OFFICE_REL}}}id", f"rId{number}")
            subelement(links, PACKAGE_REL, "Relationship", Id=f"rId{number}", Type=f"{OFFICE_REL}/worksheet", Target=target)
            data = element(MAIN, "worksheet")
            if filter_headers and not hidden:
                views = subelement(data, MAIN, "sheetViews")
                view = subelement(views, MAIN, "sheetView", workbookViewId="0")
                subelement(view, MAIN, "pane", xSplit="2", ySplit="1", topLeftCell="C2",
                           activePane="bottomRight", state="frozen")
            columns = subelement(data, MAIN, "cols")
            for index, width in enumerate(widths, 1):
                subelement(columns, MAIN, "col", min=str(index), max=str(index), width=str(width), customWidth="1")
            _write_sheet(archive, target, data, title, widths, rows, filter_headers and not hidden)
        for name, node in (
            ("[Content_Types].xml", types), ("_rels/.rels", root_links), ("xl/workbook.xml", workbook),
            ("xl/_rels/workbook.xml.rels", links),
        ):
            archive.writestr(name, etree.tostring(node, encoding="utf-8", xml_declaration=True))



def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["read", "write"])
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--sheet", default="")
    args = parser.parse_args()
    try:
        if args.command == "write":
            export_xlsx(args.output, json.loads(args.input.read_text(encoding="utf-8"))["rows"])
        else:
            read = read_xls if args.input.suffix.lower() == ".xls" else read_xlsx
            sheets = [{"sheet": name, "rows": rows} for name, rows in read(args.input, args.sheet)]
            args.output.write_text(json.dumps({"sheets": sheets}, ensure_ascii=False), encoding="utf-8")
        return 0
    except Exception as error:
        sys.stderr.buffer.write(str(error).encode("utf-8", errors="replace"))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
