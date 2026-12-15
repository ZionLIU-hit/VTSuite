"""Telemetry worksheet adapter. Unit of start is bits, unit of length is bytes."""
from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from itertools import chain
from pathlib import Path

from .legacy_xls_exporter import _conversion, _input_type
from .legacy_xls_importer import _issue, _integer_type
from .testing_excel import read_xlsx, write_workbook

HEADERS = ("编号", "遥测名称", "起始位", "长度", "公式", "公式系数", "数据类型",
           "单位", "正常值范围", "缺省显示类型", "物理意义")
_META = "_VTSuite"
_FORMAT = "VTSuite.Telemetry.1"
_MISSING = {"", "/", "／"}


def _optional(value):
    return "" if value in _MISSING else value


def _width_and_start(start, length):
    try:
        offset, size = Decimal(start), Decimal(length)
        if (not offset.is_finite() or not size.is_finite() or not 0 <= offset <= 2**53 - 1
                or not 0 < size <= 2**31 - 1 or offset != int(offset) or size % Decimal("0.125")):
            raise ValueError
        return int(offset), int(size * 8)
    except (InvalidOperation, ValueError):
        raise ValueError("起始位需为从 0 开始的整数位号，长度需为 0.125 字节的正整数倍。") from None


def _layout(start, length, label):
    offset, bits = _width_and_start(start, length)
    byte, within = divmod(offset, 8)
    span = (within + bits + 7) // 8
    label = re.sub(r"\s+", "", label).replace("整型", "整数")
    match = re.fullmatch(r"(补码整数|无符号整数)(?:[_＿]?(\d+)字节)?", label)
    if match:
        if match[2] and int(match[2]) * 8 != bits:
            raise ValueError(f"{label} 与长度 {length} 字节不符。")
        dtype = _integer_type(match[1], bits)
    else:
        aliases = {"单精度浮点数": "Float32", "双精度浮点数": "Float64",
                   "单精度浮点": "Float32", "双精度浮点": "Float64",
                   "单精度浮点型": "Float32", "双精度浮点型": "Float64",
                   "float": "Float32", "double": "Float64", "布尔": "Boolean",
                   "位域": "BitField", "枚举": "Enum", "对查值": "Enum"}
        types = ("UInt8", "UInt16", "UInt32", "UInt64", "Int8", "Int16", "Int32",
                 "Int64", "Float32", "Float64", "Boolean", "BitField", "Enum")
        aliases.update({name.lower(): name for name in types})
        dtype = aliases.get(label.lower())
    if not dtype:
        raise ValueError(f"不支持的数据类型“{label}”。")
    if dtype.startswith("Float") and (within or bits != int(dtype[5:])):
        raise ValueError(f"{dtype} 必须从字节边界开始并占用 {dtype[5:]} 位。")
    limit = re.search(r"\d+", dtype)
    if bits > (int(limit[0]) if limit else 64):
        raise ValueError(f"{label} 不能容纳 {bits} 位数据。")
    return {"streamPosition": byte, "streamBit": 7 - within, "declaredLength": span,
            "bitWidth": bits, "bitLsb": span * 8 - within - bits,
            "bitFieldSigned": dtype.startswith("Int"), "elementLength": span,
            "dataType": dtype}


def _mapping(text):
    # Keep punctuation inside labels. Only a delimiter followed by another key
    # starts a new mapping. Support Chinese punctuation and multi-line cells.
    result = {}
    key = r"(?:0[xX][0-9a-fA-F]+|[0-9a-fA-F]+[Hh]|[+-]?\d+)"
    text = text.strip(" \t\n\r\"“”'‘’；;。")
    for part in re.split(rf"[;；,，。\s、]+(?={key}\s*[:：])", text):
        match = re.fullmatch(rf"({key})\s*[:：]\s*(.+)", part.strip(), re.S)
        if not match:
            return {}
        code, label = match.groups()
        if code.lower().startswith("0x"):
            value = int(code, 16)
        elif code.lower().endswith("h"):
            value = int(code[:-1], 16)
        else:
            value = int(code)
        if not -(2**63) <= value < 2**63 or str(value) in result:
            raise ValueError(f"对查值 {code} 重复或超出范围。")
        result[str(value)] = label.strip()
    return result


def _visible(item):
    start = item.get("streamPosition", -1)
    offset = start * 8 + 7 - item.get("streamBit", 7) if start >= 0 else None
    bits = item.get("bitWidth") or max(0, item.get("declaredLength", 0)) * 8
    if item.get("positions"):
        pos = item["positions"]
        offset = min(p["byteOffset"] * 8 + (7 - p["bit"] if p.get("bit", -1) >= 0 else 0)
                     for p in pos)
        bits = sum(1 if p.get("bit", -1) >= 0 else 8 for p in pos)
    size = bits // 8 if bits % 8 == 0 else bits / 8
    dtype = item.get("dataType", "")
    label = dtype if dtype.endswith("Array") or dtype == "Boolean" else _input_type(item)
    if label == "补码整数" and size in (2, 3, 4):
        label += f"_{size}字节"
    if item.get("sourceFunction") or item.get("sourceCoefficient"):
        formula, coefficient = item.get("sourceFunction"), item.get("sourceCoefficient")
    else:
        try:
            formula, coefficient = _conversion(item)
        except ValueError:
            # Non-linear and derived definitions survive in the metadata sheet.
            raw = (item.get("conversion") or {}).get("formula") or item.get("formula") or {}
            formula, coefficient = raw.get("type"), raw.get("expression")
    meaning = ";".join(f"{k}:{v}" for k, v in (item.get("enumMapping") or {}).items())
    return [str(item["id"]), str(item["name"]), offset if offset is not None else "/", size or "/",
            formula or "/", coefficient or "/", label, item.get("unit") or "/",
            item.get("normalRange") or "/", item.get("displayType") or "/",
            meaning or item.get("description") or "/"]


def _metadata_rows(protocol, items):
    # Bind the metadata to stable IDs rather than row numbers, so sorting and
    # deleting visible rows also works. Chunk long JSON below Excel's cell limit.
    yield [_FORMAT]
    for record in chain((protocol,), items):
        data = json.dumps(record, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        for index in range(0, len(data), 15000):
            yield ["+" if index else "=", "[" + data[index:index + 15000] + "]"]


def export_xlsx(input_json, output):
    protocol = json.loads(Path(input_json).read_text(encoding="utf-8-sig"))
    items = protocol.pop("telemetry")
    if not isinstance(items, list) or not items:
        raise ValueError("没有可导出的遥测定义。")
    widths = (22, 35, 14, 12, 18, 28, 22, 14, 24, 19, 55)
    write_workbook(output, [
        ("遥测协议", widths, chain((HEADERS,), map(_visible, items)), False),
        (_META, (8, 60), _metadata_rows(protocol, items), True),
    ], filter_headers=True)


def _read_metadata(rows):
    if rows[0]["cells"] != [_FORMAT]:
        raise ValueError("无法识别 VTSuite 元数据版本。")
    records = []
    for row in rows[1:]:
        cells = row["cells"]
        if (row["invalid_columns"] or len(cells) != 2 or cells[0] not in ("=", "+")
                or not cells[1].startswith("[") or not cells[1].endswith("]")):
            raise ValueError("VTSuite 元数据损坏。")
        if cells[0] == "=":
            records.append([])
        if not records:
            raise ValueError("缺少 VTSuite 元数据头。")
        records[-1].append(cells[1][1:-1])
    decoded = [json.loads("".join(parts)) for parts in records]
    if not decoded or not all(isinstance(item, dict) for item in decoded):
        raise ValueError("VTSuite 元数据无效。")
    return decoded[0], {item["id"]: item for item in decoded[1:]}


def _parse(values, previous, warn):
    code, name, start, length, function, coeff, dtype, unit, normal, display, meaning = values
    if not code or not name:
        raise ValueError("编号和遥测名称不能为空。")
    item = dict(previous or {})
    old = [str(x).strip() for x in _visible(item)] if previous else [""] * len(HEADERS)
    item.update(id=code, name=name)
    for key, value in (("unit", unit), ("normalRange", normal), ("displayType", display)):
        if _optional(value):
            item[key] = value
        else:
            item.pop(key, None)

    moved = values[2:4] != old[2:4]
    if previous and moved and "/" not in old[2:4]:
        # Excel and LibreOffice may reserialize integers as e.g. "8.0".
        moved = _width_and_start(start, length) != _width_and_start(*old[2:4])
    if not previous or moved or dtype != old[6]:
        layout = _layout(start, length, dtype)
        if item.get("positions") and moved:
            warn("起始位", "位置或长度已更改，原始离散位序将改为新的连续位段。")
            item.pop("positions")
        for key in ("bitNumbering", "rawFloatPaddingMode", "positionRule"):
            item.pop(key, None)
        item.update(layout)
    if not previous or values[4:6] != old[4:6]:
        for key in ("formula", "scale", "bias", "signTelemetryId", "unsupportedConversion",
                    "sourceFunction", "sourceCoefficient"):
            item.pop(key, None)
        if item.get("availability") in {"conversion_unsupported", "conversion_unresolved"}:
            item.pop("availability")
            item.pop("enabled", None)
        conversion = item.pop("conversion", {}) or {}
        if "outputType" in conversion:
            item["conversion"] = {"outputType": conversion["outputType"]}
        if previous:
            # A new function must not inherit operands or a label from the
            # old Satellite TmFunc, even when the new coefficient is blank.
            attrs = {k: v for k, v in item.get("satelliteAttributes", {}).items()
                     if not k.startswith("TmFunc")}
            if attrs:
                item["satelliteAttributes"] = attrs
            else:
                item.pop("satelliteAttributes", None)
            item["_compileSourceFunction"] = True
        # The native import pipeline owns Func resolution, including warnings.
        if _optional(function):
            item["sourceFunction"] = function
        if _optional(coeff):
            item["sourceCoefficient"] = coeff

    if not previous or meaning != old[10]:
        item.pop("enumMapping", None)
        if item.get("semanticType") == "Enum":
            item.pop("semanticType")
        if _optional(meaning):
            mapping = _mapping(meaning)
            if mapping:
                item["enumMapping"] = mapping
                item["semanticType"] = "Enum"
            else:
                if ":" in meaning or "：" in meaning:
                    warn("物理意义", "无法解析对查值，物理意义已保留为描述。")
                item["description"] = meaning
        elif old[10] == item.get("description"):
            item.pop("description")
    return item


def import_xlsx(path):
    source = Path(path).resolve()
    protocol, previous, tables, issues = None, {}, [], []
    for name, rows in read_xlsx(source, "", row_limit=150000):
        if name == _META:
            protocol, previous = _read_metadata(rows)
        else:
            tables.append((name, rows))
    now = datetime.now(timezone.utc).isoformat()
    if protocol is None:
        protocol = {"schemaVersion": "2.0", "protocolName": source.stem,
                    "protocolVersion": now[:10], "sourceDocument": source.name}
    definitions, raw, seen = [], [], set()
    for sheet, (name, rows) in enumerate(tables):
        table = {"table_index": sheet, "sheet_name": name, "subsystem": source.stem,
                 "source_format": _FORMAT, "headers": HEADERS, "rows": [],
                 "header_mapping": {h: i for i, h in enumerate(HEADERS)}}
        header = next((i for i, row in enumerate(rows[:20]) if len(row["cells"]) >= 3
                       and row["cells"][0] in ("编号", "遥测编号", "遥测代号", "遥测ID")
                       and row["cells"][1] in ("遥测名称", "名称")), -1)
        for row in rows[header + 1:]:
            number = row["number"] - 1
            cells = row["cells"]
            values = (cells + [""] * len(HEADERS))[:len(HEADERS)]

            def warn(field, message):
                issues.append(_issue("warning", "XLSX_FIELD_WARNING", sheet, number, field, message))

            try:
                if any(i < len(HEADERS) for i in row["invalid_columns"]):
                    raise ValueError("Excel 公式或错误单元格不能作为协议字段，请改用文本或数值。")
                if len(cells) > len(HEADERS):
                    raise ValueError("遥测工作表应为 11 列，物理意义之后存在额外数据。")
                item = _parse(values, previous.get(values[0]), warn)
                if item["id"] in seen:
                    raise ValueError(f"遥测编号 {item['id']} 重复。")
                seen.add(item["id"])
            except ValueError as error:
                issues.append(_issue("error", "XLSX_ROW_INVALID", sheet, number, "row",
                                     f"{name} 第 {number + 1} 行，{error}"))
                continue
            item.update(sourceTableIndex=sheet, sourceRowIndex=number, sourceOrder=len(definitions) + 1)
            item.setdefault("sourceDocument", source.name)
            if item["id"] not in previous:
                if previous:
                    warn("编号", "新编号未匹配原定义，请核对包绑定、字节序和公式。")
                item.setdefault("subsystem", source.stem)
            definitions.append(item)
            table["rows"].append({"row_index": number, "cells": values})
        raw.append(table)
    if not definitions:
        issues.append(_issue("error", "PROTOCOL_TABLE_NOT_FOUND", -1, -1, "", "未找到可导入的遥测定义。"))
    protocol["telemetry"] = definitions
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    return {
        "schema_version": "1.0", "draft_id": "protocol-xlsx-import-" + digest[:16],
        "status": "Draft", "confirmed": False, "created_at": now,
        "source_document": str(source), "source_sha256": digest,
        "protocol": protocol, "tables": raw, "issues": issues,
        "statistics": {
            "source_format": _FORMAT, "recognized_table_count": len(raw),
            "telemetry_count": len(definitions),
            "subsystem_count": len({x.get("subsystem") for x in definitions}),
            "enum_count": sum(bool(x.get("enumMapping")) for x in definitions),
            "bitfield_count": sum(bool(x.get("bitWidth", 0) % 8) for x in definitions),
            "error_count": sum(i["severity"] == "error" for i in issues),
            "warning_count": sum(i["severity"] == "warning" for i in issues),
        },
    }
