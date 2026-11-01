from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any


LEGACY_COLUMNS = [
    "ParaCode", "ParaName", "ParaPos", "BytesOrder", "PhysicMean",
    "InputType", "DataType", "FuncStr", "Coeff",
]


def _positions(item: dict[str, Any]) -> str:
    legacy = item.get("legacy") or {}
    preserved = str(legacy.get("ParaPos") or "").strip()
    if preserved:
        return preserved
    positions = item.get("positions") or []
    if positions:
        selected: list[str] = []
        for position in positions:
            byte, bit = int(position["byteOffset"]), int(position.get("bit", -1))
            if bit >= 0:
                selected.append(f"{byte}.{bit}")
            else:
                selected.extend(f"{byte}.{bit}" for bit in range(7, -1, -1))
        return ",".join(selected)
    start = max(0, int(item.get("streamPosition", 0)))
    length = max(1, int(item.get("declaredLength", 1)))
    width = int(item.get("bitWidth") or 0)
    if width > 0 and not item.get("isDerivedBitField"):
        bit = int(item.get("streamBit", 7))
        selected: list[str] = []
        for _ in range(width):
            selected.append(f"{start}.{bit}")
            bit -= 1
            if bit < 0:
                start += 1
                bit = 7
        return ",".join(selected)
    if item.get("isDerivedBitField"):
        return ",".join(
            f"{byte}.{bit}"
            for byte in range(start, start + length)
            for bit in range(8)
        )
    if length > 1:
        # Whole-byte legacy Motorola ranges are reordered by the native XLS
        # adapter. Explicit physical bits preserve the canonical MSB-to-LSB
        # extraction order for both byte orders through that same adapter.
        byte_order = range(start + length - 1, start - 1, -1) \
            if item.get("endianness", "BigEndian") == "LittleEndian" \
            else range(start, start + length)
        return ",".join(f"{byte}.{bit}" for byte in byte_order for bit in range(7, -1, -1))
    return ",".join(str(byte) for byte in range(start, start + length))


def _physical_mean(item: dict[str, Any]) -> str:
    mapping = item.get("enumMapping") or {}
    if mapping:
        return ";".join(f"{key}:{value}" for key, value in mapping.items())
    legacy = item.get("legacy") or {}
    preserved = str(legacy.get("PhysicMean") or "").strip()
    return preserved or "十进制"


def _input_type(item: dict[str, Any]) -> str:
    data_type = str(item.get("dataType") or "")
    if data_type == "Float32":
        return "单精度浮点数"
    if data_type == "Float64":
        return "双精度浮点数"
    if data_type.startswith("Int"):
        return "补码整数"
    return "无符号整数"


def _conversion(item: dict[str, Any]) -> tuple[str, str]:
    legacy = item.get("legacy") or {}
    preserved_function = str(legacy.get("FuncStr") or "").strip()
    if preserved_function:
        return preserved_function, str(legacy.get("Coeff") or "").strip()
    conversion = item.get("conversion") or {}
    formula = conversion.get("formula") or item.get("formula") or {}
    formula_type = str(formula.get("type") or "")
    if formula_type == "Linear":
        parameters = formula.get("parameters") or {}
        return "Func0010", ",".join(format(float(parameters.get(key, default)), ".17g")
                                     for key, default in (("k", 1), ("b", 0)))
    if formula_type in {"ArithmeticExpression", "DerivedExpression"}:
        if item.get("isDerived"):
            raise ValueError(f"遥测 {item.get('id')} 是无独立物理位置的派生量，九列 XLS 不能完整表达；请导出 JSON。")
        expression = str(formula.get("expression") or "").strip()
        if not expression:
            raise ValueError(f"遥测 {item.get('id')} 的公式表达式为空。")
        for key, value in (formula.get("parameters") or {}).items():
            if isinstance(value, (int, float)):
                expression = re.sub(rf"(?<![A-Za-z0-9_]){re.escape(key)}(?![A-Za-z0-9_])",
                                    "(" + format(value, ".17g") + ")", expression)
        return "FuncExpr", expression
    if formula_type and formula_type != "Direct":
        raise ValueError(f"遥测 {item.get('id')} 的 {formula_type} 换算不能完整表达为九列 XLS；请导出 JSON。")
    scale = conversion.get("scale", item.get("scale"))
    bias = float(conversion.get("bias", item.get("bias")) or 0)
    scale_value = 1.0 if scale is None else float(scale)
    if scale_value != 1.0 and bias == 0:
        return "Func0007", format(scale_value, ".15g")
    if scale_value == 1.0 and bias > 0:
        return "Func0005", format(bias, ".15g")
    if scale_value == 1.0 and bias < 0:
        return "Func0006", format(abs(bias), ".15g")
    if scale_value != 1.0 or bias != 0:
        return "Func0010", format(scale_value, ".17g") + "," + format(bias, ".17g")
    return "Func0001", "/"


def _row(item: dict[str, Any]) -> list[str]:
    function, coefficient = _conversion(item)
    legacy = item.get("legacy") or {}
    byte_order = str(legacy.get("BytesOrder") or "").strip()
    if not byte_order:
        byte_order = "Intel" if item.get("endianness") == "LittleEndian" else "Motorola"
    return [
        str(item.get("id") or ""),
        str(item.get("name") or ""),
        _positions(item),
        byte_order,
        _physical_mean(item),
        _input_type(item),
        str(legacy.get("DataType") or item.get("dataType") or ""),
        function,
        coefficient,
    ]


def _sheet_name(name: str, used: set[str]) -> str:
    base = re.sub(r"[\\/*?:\[\]]", "_", name).strip()[:31] or "协议"
    candidate = base
    suffix = 2
    while candidate.casefold() in used:
        tail = f"_{suffix}"
        candidate = base[:31 - len(tail)] + tail
        suffix += 1
    used.add(candidate.casefold())
    return candidate


def export_legacy_xls(input_json: str | Path, output_xls: str | Path) -> None:
    try:
        import xlwt
    except ImportError as error:
        raise RuntimeError(
            "导出 .xls 需要 xlwt>=1.3,<2；请安装 tools/word_bridge/requirements.txt。"
        ) from error

    source = Path(input_json)
    if not source.is_file():
        raise FileNotFoundError(f"Protocol JSON file not found: {source.resolve()}")
    protocol = json.loads(source.read_text(encoding="utf-8"))
    telemetry = protocol.get("telemetry")
    if not isinstance(telemetry, list):
        raise ValueError("protocol.telemetry must be an array")

    grouped: dict[str, list[dict[str, Any]]] = {}
    for item in telemetry:
        grouped.setdefault(str(item.get("subsystem") or "协议"), []).append(item)

    workbook = xlwt.Workbook(encoding="utf-8")
    used_names: set[str] = set()
    for subsystem, items in grouped.items() or {"协议": []}.items():
        sheet = workbook.add_sheet(_sheet_name(subsystem, used_names))
        for row_index, item in enumerate(items):
            if str(item.get("dataType") or "").endswith("Array"):
                raise ValueError(f"遥测 {item.get('id')} 为数组，九列 XLS 不能完整表达；请导出 JSON。")
            for column_index, value in enumerate(_row(item)):
                sheet.write(row_index, column_index, value)
    destination = Path(output_xls)
    destination.parent.mkdir(parents=True, exist_ok=True)
    workbook.save(str(destination))
