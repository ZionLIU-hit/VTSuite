from __future__ import annotations

import hashlib
import json
import re
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .docx_reader import normalized_text, read_blocks, table_rows


HEADER_ALIASES = {
    "source_order": ["序号"],
    "id": ["编号", "遥测编号", "遥测ID", "参数编号"],
    "name": ["名称", "遥测名称", "参数名称"],
    "stream_position": ["位数", "起始位置", "位置"],
    "declared_length": ["长度", "数据长度"],
    "data_type": ["类型", "数据类型"],
    "scale": ["当量", "比例系数", "系数"],
    "source_symbol": ["数学符号", "符号", "变量", "代码符号", "LaTeX符号"],
    "unit": ["单位", "工程单位"],
    "description": ["数据说明", "说明", "含义"],
    "formula": ["计算方法", "处理公式", "换算关系", "公式"],
}

REQUIRED_HEADERS = {
    "source_order", "id", "name", "stream_position", "declared_length",
    "data_type", "scale",
}

SCALAR_TYPES = {
    "float32": "Float32", "float": "Float32",
    "float64": "Float64", "double": "Float64",
    "uint8": "UInt8", "int8": "Int8",
    "uint16": "UInt16", "int16": "Int16",
    "uint32": "UInt32", "int32": "Int32",
    "uint64": "UInt64", "int64": "Int64",
    "无符号整数": "UInt8", "无符号整型": "UInt8",
    "补码整数": "Int8", "补码整型": "Int8",
    "单精度浮点数": "Float32", "单精度浮点": "Float32",
    "双精度浮点数": "Float64", "双精度浮点": "Float64",
    "布尔": "Boolean", "bool": "Boolean", "boolean": "Boolean",
    # Enum/BitField are presentation semantics.  The wire representation is
    # always an integer; compatibilityDataType is kept in legacy metadata.
    "枚举": "UInt8", "enum": "UInt8",
    "位域": "UInt8", "bitfield": "UInt8",
}


def _issue(severity: str, code: str, table: int, row: int, field: str,
           message: str, suggestion: str = "") -> dict[str, Any]:
    return {
        "severity": severity,
        "code": code,
        "table_index": table,
        "row_index": row,
        "field": field,
        "message": message,
        "suggestion": suggestion,
    }


def _heading(text: str) -> str | None:
    match = re.match(r"^\s*\d+(?:\.\d+)*\s+(.+?)\s*$", text)
    return match.group(1) if match else None


def _header_map(values: list[str]) -> dict[str, int]:
    mapping: dict[str, int] = {}
    for index, value in enumerate(values):
        compact = value.replace(" ", "")
        for field, aliases in HEADER_ALIASES.items():
            if compact in {alias.replace(" ", "") for alias in aliases}:
                mapping[field] = index
                break
    return mapping


def _integer(value: str) -> int | None:
    try:
        return int(value.strip())
    except (TypeError, ValueError):
        return None


def _integer_storage_type(length: int | None, *, signed: bool = False,
                          bit_width: int = 0) -> str:
    bits = bit_width or ((length or 1) * 8)
    width = 8 if bits <= 8 else 16 if bits <= 16 else 32 if bits <= 32 else 64
    return ("Int" if signed else "UInt") + str(width)


def _scale(value: str) -> float | None:
    if not value.strip():
        return None
    try:
        return float(value.strip())
    except ValueError:
        return None


def _type(value: str) -> tuple[str | None, int, int]:
    compact = value.lower().replace(" ", "").replace("*", "×").replace("x", "×")
    array = re.fullmatch(r"(\d+)×(float32|float64|uint8|int8|uint16|int16|uint32|int32)", compact)
    if array:
        count = int(array.group(1))
        base = array.group(2)
        sizes = {"float32": 4, "float64": 8, "uint8": 1, "int8": 1,
                 "uint16": 2, "int16": 2, "uint32": 4, "int32": 4}
        names = {"float32": "Float32Array", "float64": "Float64Array",
                 "uint8": "UInt8Array", "int8": "Int8Array",
                 "uint16": "UInt16Array", "int16": "Int16Array",
                 "uint32": "UInt32Array", "int32": "Int32Array"}
        return names[base], count, sizes[base]
    return SCALAR_TYPES.get(compact), 1, -1


def _enum_note(text: str) -> tuple[str, dict[str, str]] | None:
    if "枚举" not in text and "对查值" not in text or "=" not in text:
        return None
    title, _, remainder = text.partition("：")
    if not remainder:
        title, _, remainder = text.partition(":")
    mapping = {
        match.group(1): match.group(2).strip("，,。.;； ")
        for match in re.finditer(r"(-?\d+)\s*=\s*([^、,，。；;]+)", remainder)
    }
    title = title.replace("枚举", "").replace("对查值", "").strip()
    return (title, mapping) if mapping else None


def _description_fields(text: str) -> tuple[str, str, dict[str, str]]:
    """Split exported 数据说明 into unit, free description and lookup values."""
    source = (text or "").strip()
    lookup_mapping: dict[str, str] = {}
    unit = ""
    description_parts: list[str] = []
    in_lookup = False
    for part in re.split(r"[；;]", source):
        value = part.strip()
        if not value:
            continue
        lookup_start = re.match(r"对查值\s*[：:]\s*(.*)$", value)
        lookup_value = lookup_start.group(1) if lookup_start else value
        if lookup_start or in_lookup:
            entries = list(re.finditer(r"(-?\d+)\s*=\s*([^、,，。；;]+)", lookup_value))
            if entries:
                for match in entries:
                    lookup_mapping[match.group(1)] = match.group(2).strip("，,。.;； ")
                in_lookup = True
                continue
            in_lookup = False
        unit_match = re.fullmatch(r"单位\s*[：:]\s*(.*)", value)
        if unit_match:
            unit = unit_match.group(1).strip()
        else:
            description_parts.append(value)
    return unit, "；".join(description_parts), lookup_mapping


def _bit_subfields(text: str) -> list[dict[str, Any]]:
    """Parse common Word bit-range spellings without assuming bit numbering."""
    segments: list[dict[str, Any]] = []
    patterns = [
        re.compile(r"D\s*(\d+)\s*[-:~]\s*D?\s*(\d+)\s*[：:]\s*([^；;\n]+)", re.I),
        re.compile(r"bit\s*\[\s*(\d+)\s*:\s*(\d+)\s*\]\s*[：:]\s*([^；;\n]+)", re.I),
        re.compile(r"bit\s*(\d+)\s*~\s*bit?\s*(\d+)\s*[：:]\s*([^；;\n]+)", re.I),
        re.compile(r"D\s*(\d+)\s*[：:]\s*([^；;\n]+)", re.I),
    ]
    occupied: set[tuple[int, int]] = set()
    for pattern_index, pattern in enumerate(patterns):
        for match in pattern.finditer(text):
            if pattern_index == 3:
                high = low = int(match.group(1))
                detail = match.group(2).strip()
                if any(start <= low < start + width
                       for start, width in occupied if width > 1):
                    continue
            else:
                first, second = int(match.group(1)), int(match.group(2))
                high, low = max(first, second), min(first, second)
                detail = match.group(3).strip()
            key = (low, high - low + 1)
            if key in occupied:
                continue
            occupied.add(key)
            mapping = {item.group(1): item.group(2).strip("，,。.;； ")
                       for item in re.finditer(r"(-?\d+)\s*=\s*([^、,，。；;]+)", detail)}
            name = re.split(r"[，,]", detail, maxsplit=1)[0].strip() or f"D{high}-D{low}"
            segments.append({"lsb": low, "width": high - low + 1,
                             "high": high, "name": name,
                             "description": detail, "mapping": mapping})
    return sorted(segments, key=lambda item: item["lsb"])


def _associate_enums(definitions: list[dict[str, Any]], notes: list[tuple[str, dict[str, str]]],
                     issues: list[dict[str, Any]]) -> None:
    enum_definitions = [item for item in definitions
                        if not item["dataType"].endswith("Array")
                        and item["dataType"].startswith(("UInt", "Int", "Boolean"))]
    for title, mapping in notes:
        candidates = [item for item in enum_definitions
                      if title and (title in item["name"] or item["name"] in title)]
        if len(candidates) == 1:
            candidates[0]["enumMapping"] = mapping
            continue
        explicit = [item for item in enum_definitions if item["id"] in title]
        if len(explicit) == 1:
            explicit[0]["enumMapping"] = mapping
            continue
        issues.append(_issue(
            "warning", "ENUM_MAPPING_AMBIGUOUS", -1, -1, "enumMapping",
            f"对查值说明“{title}”无法唯一关联到遥测定义。",
            "在导入预览中人工选择对应遥测。"))
    for item in enum_definitions:
        if item.get("legacy", {}).get("compatibilityDataType") == "Enum" \
                and not item["enumMapping"]:
            issues.append(_issue(
                "warning", "ENUM_MAPPING_MISSING", item["sourceTableIndex"],
                item["sourceRowIndex"], "enumMapping",
                f"遥测 {item['id']} 缺少对查值定义。",
                "补充或人工关联表外对查值说明。"))


def import_protocol(path: str | Path) -> dict[str, Any]:
    source = Path(path).resolve()
    if not source.is_file():
        raise FileNotFoundError(f"DOCX file not found: {source}")
    if source.suffix.lower() != ".docx":
        raise ValueError("Only .docx files are supported")

    _, blocks = read_blocks(source)
    issues: list[dict[str, Any]] = []
    definitions: list[dict[str, Any]] = []
    raw_tables: list[dict[str, Any]] = []
    enum_notes: list[tuple[str, dict[str, str]]] = []
    subsystem = ""
    recognized_tables = 0

    for block in blocks:
        if block.kind == "paragraph":
            text = normalized_text(block.value.text)
            heading = _heading(text)
            if heading:
                subsystem = heading
            note = _enum_note(text)
            if note:
                enum_notes.append(note)
            continue

        rows = list(table_rows(block.value))
        if not rows:
            continue
        mapping = _header_map(rows[0])
        table_entry = {
            "table_index": block.index,
            "subsystem": subsystem,
            "headers": rows[0],
            "header_mapping": mapping,
            "rows": [],
        }
        if not REQUIRED_HEADERS.issubset(mapping):
            for row_index, row in enumerate(rows[1:], start=1):
                if any(row):
                    table_entry["rows"].append({"row_index": row_index,
                                                "cells": row, "values": {}})
            raw_tables.append(table_entry)
            missing = sorted(REQUIRED_HEADERS - mapping.keys())
            issues.append(_issue(
                "error", "PROTOCOL_HEADER_UNRECOGNIZED", block.index, 0,
                "header_mapping",
                f"协议表头无法自动完整映射，缺少：{', '.join(missing)}。",
                "在导入预览的字段映射页为每个内部字段选择 Word 列。"))
            continue
        recognized_tables += 1
        for row_index, row in enumerate(rows[1:], start=1):
            if not any(row):
                continue
            raw = {field: row[column] if column < len(row) else ""
                   for field, column in mapping.items()}
            table_entry["rows"].append({"row_index": row_index,
                                        "cells": row, "values": raw})
            telemetry_id = raw["id"].strip()
            name = raw["name"].strip()
            source_order = _integer(raw["source_order"])
            position = _integer(raw["stream_position"])
            length = _integer(raw["declared_length"])
            data_type, element_count, element_length = _type(raw["data_type"])
            compact_data_type = raw["data_type"].lower().replace(" ", "")
            compatibility_type = (
                "Enum" if compact_data_type in {"枚举", "enum"}
                else "BitField" if compact_data_type in {"位域", "bitfield"}
                else "")
            if compatibility_type and data_type and not data_type.endswith("Array"):
                data_type = _integer_storage_type(length)

            if not telemetry_id:
                issues.append(_issue("error", "TELEMETRY_ID_EMPTY", block.index,
                                     row_index, "id", "遥测 ID 为空。"))
            if not name:
                issues.append(_issue("error", "TELEMETRY_NAME_EMPTY", block.index,
                                     row_index, "name", "遥测名称为空。"))
            if position is None:
                issues.append(_issue("error", "STREAM_POSITION_INVALID", block.index,
                                     row_index, "streamPosition",
                                     f"位置“{raw['stream_position']}”不是整数。"))
            if length is None or length <= 0:
                issues.append(_issue("error", "DECLARED_LENGTH_INVALID", block.index,
                                     row_index, "declaredLength",
                                     f"长度“{raw['declared_length']}”非法。"))
            if data_type is None:
                issues.append(_issue("error", "UNSUPPORTED_PROTOCOL_TYPE", block.index,
                                     row_index, "dataType",
                                     f"不支持的数据类型“{raw['data_type']}”。"))
            if data_type and data_type.endswith("Array") and length is not None \
                    and element_count * element_length != length:
                issues.append(_issue("error", "ARRAY_LENGTH_CONFLICT", block.index,
                                     row_index, "declaredLength",
                                     f"数组长度 {length} 与 {element_count}×{element_length} 不一致。"))

            parsed_scale = _scale(raw["scale"])
            if not raw["scale"].strip():
                issues.append(_issue("warning", "SCALE_MISSING", block.index,
                                     row_index, "scale", f"{telemetry_id} 的当量为空。",
                                     "保留 null；模拟阶段可临时按 1 处理。"))
            elif parsed_scale is None:
                issues.append(_issue("error", "SCALE_INVALID", block.index,
                                     row_index, "scale", f"当量“{raw['scale']}”不是数字。"))
            if not subsystem:
                issues.append(_issue("warning", "SUBSYSTEM_MISSING", block.index,
                                     row_index, "subsystem", f"{telemetry_id} 所在章节为空。"))

            planned = "建议补充" in subsystem or "计划" in subsystem
            combined_unit, combined_description, combined_mapping = _description_fields(
                raw.get("description", ""))
            definition = {
                "id": telemetry_id,
                "name": name,
                "aliases": [],
                "subsystem": subsystem or "未分类",
                "description": combined_description,
                "unit": raw.get("unit", "").strip() or combined_unit,
                "dataType": data_type or "Unknown",
                "scale": parsed_scale,
                "bias": 0.0,
                "writable": False,
                "sourceOrder": source_order or 0,
                "sourceDocument": source.name,
                "sourceTableIndex": block.index,
                "sourceRowIndex": row_index,
                "sourceSymbol": raw.get("source_symbol", "").strip(),
                "streamPosition": position if position is not None else -1,
                "streamBit": 7,
                "declaredLength": length if length is not None else -1,
                "positionRule": "current_plus_length_plus_one",
                "elementCount": element_count,
                "elementLength": element_length,
                "bitLsb": 0,
                "bitWidth": (length or 0) * 8 if compatibility_type == "BitField" else 0,
                "bitFieldSigned": False,
                "enumMapping": combined_mapping,
                "bitMapping": {},
                "endianness": "BigEndian",
                "bitNumbering": "Unspecified",
                "enabled": not planned,
                "availability": "planned" if planned else "available",
            }
            if compatibility_type:
                definition["legacy"] = {"compatibilityDataType": compatibility_type}
            # The existing description column carries explicit physical range
            # annotations for independent fields without inventing bit mappings.
            physical_note = definition.get("description", "")
            first_bit = re.search(r"取位起点\s*D([0-7])", physical_note)
            bit_width = re.search(r"位宽\s*(\d+)", physical_note)
            if first_bit and bit_width:
                definition["streamBit"] = int(first_bit.group(1))
                definition["bitWidth"] = int(bit_width.group(1))
                definition["bitLsb"] = 0
                definition["bitFieldSigned"] = data_type.startswith("Int")
                definition["semanticType"] = "BitField"
            byte_order = re.search(r"字节序\s*(BigEndian|LittleEndian)", physical_note)
            if byte_order:
                definition["endianness"] = byte_order.group(1)
            numbering = re.search(r"位序\s*(LSB0|MSB0)", physical_note)
            if numbering:
                definition["bitNumbering"] = numbering.group(1)
            formula_text = raw.get("formula", "").strip()
            if formula_text and formula_text != "raw":
                functions = {"abs", "sqrt", "pow", "min", "max", "round", "floor", "ceil",
                             "sin", "cos", "tan", "asin", "acos", "atan", "atan2", "exp",
                             "log", "log10", "pi", "e", "raw", "k", "b"}
                dependencies = ["raw"]
                for token in re.finditer(r"(?<![A-Za-z0-9_])[A-Za-z_][A-Za-z0-9_]*", formula_text):
                    variable = token.group(0)
                    if formula_text[token.end():].lstrip().startswith("("):
                        continue
                    if variable.lower() not in functions and variable not in dependencies:
                        dependencies.append(variable)
                definition["formula"] = {
                    "formulaId": f"{telemetry_id}-formula",
                    "type": "ArithmeticExpression",
                    "expression": formula_text,
                    "dependencies": dependencies,
                    "parameters": {},
                    "missingPolicy": "Invalid",
                    "maxAgeMs": 100,
                }
            if compatibility_type == "BitField":
                subfields = _bit_subfields(definition["description"])
                if subfields:
                    issues.append(_issue("warning", "BIT_NUMBERING_MISSING", block.index,
                                         row_index, "bitNumbering",
                                         f"打包字段 {telemetry_id} 缺少 LSB0/MSB0 定义，拆分草稿需人工确认。"))
                    issues.append(_issue("warning", "ENDIANNESS_MISSING", block.index,
                                         row_index, "endianness",
                                         f"打包字段 {telemetry_id} 缺少明确字节序，草稿暂按 BigEndian 展示。",
                                         "在导入预览中明确选择 BigEndian 或 LittleEndian。"))
                    for field in subfields:
                        suffix = (f"D{field['high']}" if field["width"] == 1
                                  else f"D{field['high']}D{field['lsb']}")
                        logical = dict(definition)
                        span = ((7 - field["high"]) + field["width"] + 7) // 8
                        logical.update({
                            "id": f"{telemetry_id}_{suffix}",
                            "name": field["name"],
                            # Explicitly described subfields are independent
                            # telemetry definitions.  Their physical range is
                            # carried directly by streamBit/bitWidth; no parent
                            # ID or derived-child relationship is created.
                            "streamBit": field["high"],
                            "declaredLength": span,
                            "elementLength": span,
                            "bitLsb": 0,
                            "bitWidth": field["width"],
                            "dataType": _integer_storage_type(
                                span, bit_width=field["width"]),
                            "description": field["description"],
                            "enumMapping": field["mapping"],
                        })
                        if not field["mapping"]:
                            issues.append(_issue("warning", "BIT_MAPPING_MISSING",
                                                 block.index, row_index, "enumMapping",
                                                 f"{logical['id']} 缺少值映射。"))
                        if field["width"] > 1 and set(field["mapping"]) == {"0", "1"}:
                            issues.append(_issue("warning", "BITFIELD_MAPPING_INCOMPLETE",
                                                 block.index, row_index, "enumMapping",
                                                 f"{logical['id']} 的 2 及以上取值未定义。"))
                        definitions.append(logical)
                    continue
                issues.append(_issue("warning", "BIT_MAPPING_MISSING", block.index,
                                     row_index, "bitMapping",
                                     f"位域遥测 {telemetry_id} 缺少逐位定义。"))
            if data_type in {"Float32", "Float64"} and length is not None:
                expected_length = 4 if data_type == "Float32" else 8
                if length != expected_length:
                    issues.append(_issue(
                        "error", "FLOAT_BIT_WIDTH_INVALID", block.index, row_index,
                        "declaredLength",
                        f"{data_type} 必须占用 {expected_length * 8} bit，实际为 {length * 8} bit。"))
            if formula_text and combined_mapping:
                issues.append(_issue(
                    "warning", "FORMULA_MAPPING_AMBIGUOUS", block.index, row_index,
                    "enumMapping", "当前遥测同时配置了对查值和公式，请确认显示语义。",
                    "对查值按原始值显示；公式用于工程值。"))
            if planned:
                issues.append(_issue("warning", "PLANNED_TELEMETRY", block.index,
                                     row_index, "availability",
                                     f"{telemetry_id} 是计划遥测，默认禁用。"))
            definitions.append(definition)
        raw_tables.append(table_entry)

    if recognized_tables == 0:
        issues.append(_issue("error", "PROTOCOL_TABLE_NOT_FOUND", -1, -1, "",
                             "未找到具有标准协议表头的表格。"))

    counts = Counter(item["id"] for item in definitions if item["id"])
    for telemetry_id, count in counts.items():
        if count > 1:
            item = next(value for value in definitions if value["id"] == telemetry_id)
            issues.append(_issue("error", "DUPLICATE_TELEMETRY_ID",
                                 item["sourceTableIndex"], item["sourceRowIndex"], "id",
                                 f"遥测 ID {telemetry_id} 重复。",
                                 "检查 Word 表格或修改编号。"))

    _associate_enums(definitions, enum_notes, issues)
    compatibility_types = [item.get("legacy", {}).get("compatibilityDataType", "")
                           for item in definitions]
    subsystems = {item["subsystem"] for item in definitions}
    errors = sum(issue["severity"] == "error" for issue in issues)
    warnings = sum(issue["severity"] == "warning" for issue in issues)
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    now = datetime.now(timezone.utc).isoformat()
    return {
        "schema_version": "1.0",
        "draft_id": f"protocol-import-{digest[:16]}",
        "status": "Draft",
        "confirmed": False,
        "created_at": now,
        "source_document": str(source),
        "source_sha256": digest,
        "protocol": {
            "schemaVersion": "2.0",
            "protocolName": source.stem,
            "protocolVersion": now[:10],
            "sourceDocument": source.name,
            "telemetry": definitions,
        },
        "tables": raw_tables,
        "issues": issues,
        "statistics": {
            "recognized_table_count": recognized_tables,
            "telemetry_count": len(definitions),
            "subsystem_count": len(subsystems),
            "scalar_count": sum(not item["dataType"].endswith("Array")
                                 for item in definitions),
            "array_count": sum(item["dataType"].endswith("Array")
                                for item in definitions),
            "bitfield_count": sum(value == "BitField" for value in compatibility_types),
            "enum_count": sum(value == "Enum" or bool(item["enumMapping"])
                               for value, item in zip(compatibility_types, definitions)),
            "planned_count": sum(item["availability"] == "planned" for item in definitions),
            "error_count": errors,
            "warning_count": warnings,
        },
    }


def write_draft(draft: dict[str, Any], output: str | Path) -> None:
    Path(output).write_text(json.dumps(draft, ensure_ascii=False, indent=2), encoding="utf-8")
