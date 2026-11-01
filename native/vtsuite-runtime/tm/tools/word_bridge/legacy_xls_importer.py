from __future__ import annotations

import hashlib
import json
import math
import re
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


LEGACY_COLUMNS = [
    "ParaCode", "ParaName", "ParaPos", "BytesOrder", "PhysicMean",
    "InputType", "DataType", "FuncStr", "Coeff",
]


def _cell_text(cell: Any) -> str:
    """Return the stable text form used by the legacy nine-column records."""
    # Import lazily so DOCX-only users do not need xlrd installed.
    import xlrd

    if cell.ctype in (xlrd.XL_CELL_EMPTY, xlrd.XL_CELL_BLANK):
        return ""
    if cell.ctype == xlrd.XL_CELL_BOOLEAN:
        return "1" if cell.value else "0"
    if cell.ctype == xlrd.XL_CELL_NUMBER:
        value = float(cell.value)
        if math.isfinite(value) and value.is_integer():
            return str(int(value))
        return format(value, ".15g")
    return str(cell.value).strip()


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


def _positions(text: str) -> list[tuple[int, int | None]] | None:
    result: list[tuple[int, int | None]] = []
    for part in text.replace("；", ",").replace(";", ",").split(","):
        token = part.strip()
        if not token:
            continue
        match = re.fullmatch(r"(\d+)(?:\.(\d+))?", token)
        if not match:
            return None
        bit = int(match.group(2)) if match.group(2) is not None else None
        if bit is not None and not 0 <= bit <= 7:
            return None
        result.append((int(match.group(1)), bit))
    return result or None


def _bit_layout(positions: list[tuple[int, int | None]]) -> tuple[int, int, int, int, bool]:
    """Return byte start, bit start, bit width, byte span and contiguity.

    Legacy ParaPos is the authoritative physical layout.  Bit positions are
    normalized from the lowest byte upward, with D7 as the first bit in a byte;
    this matches the editor's byte/D-bit presentation and does not infer
    anything from the telemetry ID.
    """
    byte_positions = [byte for byte, _ in positions]
    first_byte = min(byte_positions)
    last_byte = max(byte_positions)
    explicit = [(byte, bit) for byte, bit in positions if bit is not None]
    span = last_byte - first_byte + 1
    if len(explicit) != len(positions):
        return first_byte, 7, span * 8, span, True

    first_byte_bits = [bit for byte, bit in explicit if byte == first_byte]
    stream_bit = max(first_byte_bits) if first_byte_bits else 7
    width = len(explicit)
    expected: list[tuple[int, int]] = []
    current_byte, current_bit = first_byte, stream_bit
    for _ in range(width):
        expected.append((current_byte, current_bit))
        current_bit -= 1
        if current_bit < 0:
            current_byte += 1
            current_bit = 7
    return first_byte, stream_bit, width, span, set(explicit) == set(expected)


def _integer_type(input_type: str, bit_count: int) -> str | None:
    if input_type == "单精度浮点数":
        return "Float32"
    if input_type == "双精度浮点数":
        return "Float64"
    signed = input_type == "补码整数"
    if input_type not in {"无符号整数", "补码整数"}:
        return None
    width = 8 if bit_count <= 8 else 16 if bit_count <= 16 else 32 if bit_count <= 32 else 64
    return ("Int" if signed else "UInt") + str(width)


def _enum_mapping(text: str) -> dict[str, str]:
    if not text or text.strip() == "十进制":
        return {}
    mapping: dict[str, str] = {}
    for item in re.split(r"[;；]", text):
        parts = re.split(r"[:：]", item, maxsplit=1)
        if len(parts) != 2:
            continue
        key_text, label = (part.strip() for part in parts)
        try:
            if key_text.lower().startswith("0x"):
                key = int(key_text, 16)
            elif key_text.upper().endswith("H"):
                key = int(key_text[:-1], 16)
            else:
                key = int(key_text, 10)
        except ValueError:
            continue
        mapping[str(key)] = label
    return mapping


def _linear_conversion(func: str, coeff: str) -> tuple[float | None, float, str | None]:
    if func in {"Func0001", "Func0002", "Func0003", "Func0004"}:
        return 1.0, 0.0, None
    if func in {"Func0005", "Func0006", "Func0007", "Func0008"}:
        try:
            number = float(coeff.replace("E", "e"))
        except ValueError:
            return None, 0.0, "换算系数不是数字"
        if func == "Func0005":
            return 1.0, number, None
        if func == "Func0006":
            return 1.0, -number, None
        if func == "Func0007":
            return number, 0.0, None
        if number == 0.0:
            return None, 0.0, "除数不能为零"
        return 1.0 / number, 0.0, None
    if func == "Func0017":
        # TMDisplay DecodeRecord.cs always supplies arguments[1] as zero.  Its generated
        # expression therefore follows the false branch: value1 * the second coefficient.
        parts = [part.strip() for part in coeff.split(",")]
        if len(parts) == 2:
            try:
                return float(parts[1].replace("E", "e")), 0.0, None
            except ValueError:
                pass
        return None, 0.0, "Func0017 系数应为“遥测代号,数值系数”"
    if func == "Func0010":
        parts = [part.strip() for part in coeff.split(",")]
        if len(parts) == 2:
            try:
                return (float(parts[0].replace("E", "e")),
                        float(parts[1].replace("E", "e")), None)
            except ValueError:
                pass
        return None, 0.0, "Func0010 系数应为“k,b”"
    if func in {"FuncExpr", "FuncIfelse"}:
        # FuncExpr is copied into FormulaDefinition below.  FuncIfelse has no
        # stable expression representation in the legacy nine-column record;
        # keep its original fields and retain the historical identity fallback.
        return 1.0, 0.0, None
    return None, 0.0, f"未识别旧版换算函数 {func}"


def _legacy_formula(func: str, scale: float | None, bias: float,
                    telemetry_id: str, coefficient: str) -> dict[str, Any] | None:
    if func == "FuncExpr" and coefficient.strip() \
            and "功能未实现" not in coefficient:
        expression = re.sub(r"\bMath\.", "", coefficient.strip(), flags=re.IGNORECASE)
        expression = re.sub(r"\bln\b", "log", expression, flags=re.IGNORECASE)
        if telemetry_id:
            expression = re.sub(rf"(?<![A-Za-z0-9_]){re.escape(telemetry_id)}"
                                rf"(?![A-Za-z0-9_])", "raw", expression,
                                flags=re.IGNORECASE)
        functions = {"abs", "sqrt", "pow", "min", "max", "round", "floor", "ceil",
                     "sin", "cos", "tan", "asin", "acos", "atan", "atan2", "exp",
                     "log", "log10"}
        dependencies = ["raw"]
        for token in re.finditer(r"(?<![A-Za-z0-9_])[A-Za-z_][A-Za-z0-9_]*", expression):
            name = token.group(0)
            if expression[token.end():].lstrip().startswith("("):
                continue
            if name.lower() in functions or name.lower() in {"raw", "k", "b"} \
                    or name in dependencies:
                continue
            dependencies.append(name)
        return {
            "formulaId": f"{telemetry_id}-legacy-{func}",
            "type": "ArithmeticExpression",
            "expression": expression,
            "dependencies": dependencies,
            "parameters": {},
            "missingPolicy": "Invalid",
            "maxAgeMs": 100,
        }
    if func not in {"Func0001", "Func0002", "Func0003", "Func0004",
                    "Func0005", "Func0006", "Func0007", "Func0008",
                    "Func0017", "Func0010"} \
            or scale is None:
        return None
    return {
        "formulaId": f"{telemetry_id}-legacy-{func}",
        "type": "Linear",
        "expression": "",
        "dependencies": ["raw"],
        "parameters": {"k": scale, "b": bias},
        "missingPolicy": "Invalid",
        "maxAgeMs": 100,
    }


def _definition(values: dict[str, str], source: Path, sheet_name: str,
                sheet_index: int, row_index: int,
                issues: list[dict[str, Any]], *, subsystem: str | None = None,
                legacy_values: dict[str, str] | None = None) -> dict[str, Any]:
    telemetry_id = values["ParaCode"].strip()
    name = values["ParaName"].strip()
    positions = _positions(values["ParaPos"])
    if not telemetry_id:
        issues.append(_issue("error", "TELEMETRY_ID_EMPTY", sheet_index, row_index,
                             "ParaCode", "ParaCode 为空。"))
    if not name:
        issues.append(_issue("error", "TELEMETRY_NAME_EMPTY", sheet_index, row_index,
                             "ParaName", "ParaName 为空。"))
    if not positions:
        issues.append(_issue("error", "LEGACY_POSITION_INVALID", sheet_index, row_index,
                             "ParaPos", f"无法解析 ParaPos“{values['ParaPos']}”。"))
        positions = [(0, None)]

    first_byte, stream_bit, bit_width, declared_length, contiguous = _bit_layout(positions)
    has_explicit_bits = all(bit is not None for _, bit in positions)
    bit_count = bit_width
    data_type = _integer_type(values["InputType"].strip(), bit_count)
    if data_type is None:
        issues.append(_issue("error", "UNSUPPORTED_PROTOCOL_TYPE", sheet_index, row_index,
                             "InputType", f"不支持的 InputType“{values['InputType']}”。"))
        data_type = "UInt64"

    enum_mapping = _enum_mapping(values["PhysicMean"])
    original_data_type = values.get("DataType", "").strip()
    compatibility_type = ""
    if original_data_type in {"Enum", "enum", "枚举"}:
        compatibility_type = "Enum"
    elif original_data_type in {"BitField", "bitfield", "位域"} or (
            has_explicit_bits and (bit_count != declared_length * 8 or stream_bit != 7)):
        compatibility_type = "BitField"
    elif enum_mapping:
        compatibility_type = "Enum"
    if values["PhysicMean"].strip() not in {"", "十进制"} and not enum_mapping:
        issues.append(_issue(
            "warning", "LEGACY_PHYSIC_MEAN_UNPARSED", sheet_index, row_index,
            "PhysicMean", f"PhysicMean 已原样保留，但未能转换为枚举：{values['PhysicMean']}",
            "实时解码仍可使用 legacy.PhysicMean 和旧版换算规则。"))

    function = values["FuncStr"].strip()
    coefficient = values["Coeff"].strip()
    scale, bias, conversion_warning = _linear_conversion(function, coefficient)
    if conversion_warning:
        issues.append(_issue(
            "warning", "LEGACY_CONVERSION_REQUIRES_DECODER", sheet_index, row_index,
            "FuncStr", conversion_warning,
            "协议字段已完整保留；由 VTMonitor 旧协议解码器执行确定性换算。"))
    if has_explicit_bits and not contiguous:
        issues.append(_issue(
            "warning", "LEGACY_POSITION_NONCONTIGUOUS", sheet_index, row_index,
            "ParaPos", f"ParaPos“{values['ParaPos']}”不是连续位段，仍按原始位置保留。",
            "请确认该字段是否需要拆分为多个独立遥测。"))

    if has_explicit_bits and data_type in {"Float32", "Float64"}:
        expected_width = 32 if data_type == "Float32" else 64
        if bit_count != expected_width or stream_bit != 7:
            issues.append(_issue(
                "error", "FLOAT_BIT_WIDTH_INVALID", sheet_index, row_index,
                "ParaPos",
                f"{data_type} 必须占用 {expected_width} bit 且从 D7 对齐，"
                f"实际为 {bit_count} bit、D{stream_bit}。"))
    legacy = dict(legacy_values or values)
    legacy.update({
        "SheetName": sheet_name,
        "SourceFile": source.name,
    })
    if compatibility_type:
        legacy["compatibilityDataType"] = compatibility_type
    sign_telemetry_id = ""
    if function == "Func0017":
        parts = [part.strip() for part in coefficient.split(",")]
        if len(parts) == 2:
            sign_telemetry_id = parts[0]
    definition = {
        "id": telemetry_id,
        "name": name,
        "aliases": [],
        "subsystem": subsystem or source.stem,
        "description": values["PhysicMean"].strip(),
        "unit": "",
        "dataType": data_type,
        "scale": scale,
        "bias": bias,
        "writable": False,
        "sourceOrder": row_index + 1,
        "sourceDocument": source.name,
        "sourceTableIndex": sheet_index,
        "sourceRowIndex": row_index,
        "sourceSymbol": telemetry_id,
        "streamPosition": first_byte,
        "streamBit": stream_bit,
        "declaredLength": declared_length,
        "positionRule": "legacy_para_pos",
        "elementCount": 1,
        "elementLength": declared_length,
        "enumMapping": enum_mapping,
        "bitMapping": {},
        "bitLsb": max(0, declared_length * 8 - 7 + stream_bit - bit_width)
        if has_explicit_bits and contiguous else 0,
        "bitWidth": bit_width if has_explicit_bits else 0,
        "bitFieldSigned": data_type.startswith("Int"),
        "endianness": "LittleEndian" if values["BytesOrder"].strip() == "Intel"
            else "BigEndian",
        "bitNumbering": "Unspecified",
        "enabled": True,
        "availability": "available",
        "legacy": legacy,
    }
    if sign_telemetry_id:
        definition["signTelemetryId"] = sign_telemetry_id
    formula = _legacy_formula(function, scale, bias, telemetry_id, coefficient)
    if formula:
        definition["formula"] = formula
        if enum_mapping:
            issues.append(_issue(
                "warning", "FORMULA_MAPPING_AMBIGUOUS", sheet_index, row_index,
                "enumMapping", "当前遥测同时配置了对查值和公式，请确认显示语义。",
                "对查值按原始值显示；公式用于工程值。"))
    return definition


def import_legacy_xls(path: str | Path) -> dict[str, Any]:
    source = Path(path).resolve()
    if not source.is_file():
        raise FileNotFoundError(f"XLS file not found: {source}")
    if source.suffix.lower() != ".xls":
        raise ValueError("Only legacy .xls files are supported")
    try:
        import xlrd
    except ImportError as error:
        raise RuntimeError(
            "读取 .xls 需要 xlrd>=2.0,<3；请安装 tools/word_bridge/requirements.txt。") from error

    workbook = xlrd.open_workbook(str(source), on_demand=True)
    issues: list[dict[str, Any]] = []
    definitions: list[dict[str, Any]] = []
    raw_tables: list[dict[str, Any]] = []
    try:
        for sheet_index, sheet in enumerate(workbook.sheets()):
            table = {
                "table_index": sheet_index,
                "subsystem": source.stem,
                "headers": LEGACY_COLUMNS,
                "header_mapping": {name: index for index, name in enumerate(LEGACY_COLUMNS)},
                "rows": [],
                "source_format": "TMDisplayLegacyXls9Column",
                "sheet_name": sheet.name,
            }
            if sheet.ncols != len(LEGACY_COLUMNS):
                issues.append(_issue(
                    "error", "LEGACY_XLS_COLUMN_COUNT_INVALID", sheet_index, 0,
                    "columns", f"工作表 {sheet.name} 应为 9 列，实际为 {sheet.ncols} 列。"))
            for row_index in range(sheet.nrows):
                cells = [_cell_text(sheet.cell(row_index, column))
                         if column < sheet.ncols else ""
                         for column in range(len(LEGACY_COLUMNS))]
                if not any(cells):
                    continue
                values = dict(zip(LEGACY_COLUMNS, cells))
                table["rows"].append({
                    "row_index": row_index,
                    "cells": cells,
                    "values": values,
                })
                definitions.append(_definition(
                    values, source, sheet.name, sheet_index, row_index, issues))
            raw_tables.append(table)
    finally:
        workbook.release_resources()

    counts = Counter(item["id"] for item in definitions if item["id"])
    for telemetry_id, count in counts.items():
        if count > 1:
            item = next(value for value in definitions if value["id"] == telemetry_id)
            issues.append(_issue(
                "error", "DUPLICATE_TELEMETRY_ID", item["sourceTableIndex"],
                item["sourceRowIndex"], "ParaCode",
                f"遥测 ID {telemetry_id} 在工作簿中重复 {count} 次。"))

    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    now = datetime.now(timezone.utc).isoformat()
    errors = sum(issue["severity"] == "error" for issue in issues)
    warnings = sum(issue["severity"] == "warning" for issue in issues)
    compatibility_types = [item.get("legacy", {}).get("compatibilityDataType", "")
                           for item in definitions]
    return {
        "schema_version": "1.0",
        "draft_id": f"protocol-xls-import-{digest[:16]}",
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
            "source_format": "TMDisplayLegacyXls9Column",
            "recognized_table_count": len(raw_tables),
            "telemetry_count": len(definitions),
            "subsystem_count": 1 if definitions else 0,
            "scalar_count": len(definitions),
            "array_count": 0,
            "bitfield_count": sum(value == "BitField" for value in compatibility_types),
            "enum_count": sum(value == "Enum" or bool(item["enumMapping"])
                               for value, item in zip(compatibility_types, definitions)),
            "planned_count": 0,
            "error_count": errors,
            "warning_count": warnings,
        },
    }


def write_draft(draft: dict[str, Any], output: str | Path) -> None:
    destination = Path(output)
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(json.dumps(draft, ensure_ascii=False, indent=2), encoding="utf-8")
