from __future__ import annotations

import base64
import json
import os
import re
from collections import OrderedDict
from pathlib import Path
from typing import Any

from docx import Document


_SYMBOL_SOURCE_PREFIX = "VTMS_SOURCE:"
_LATEX_COMMANDS = {
    "alpha": "\u03b1", "beta": "\u03b2", "gamma": "\u03b3", "delta": "\u03b4",
    "epsilon": "\u03b5", "theta": "\u03b8", "lambda": "\u03bb", "mu": "\u03bc",
    "pi": "\u03c0", "rho": "\u03c1", "sigma": "\u03c3", "tau": "\u03c4",
    "phi": "\u03c6", "psi": "\u03c8", "omega": "\u03c9", "Delta": "\u0394",
    "Omega": "\u03a9", "Sigma": "\u03a3",
}
_SCRIPT_PATTERN = re.compile(
    r"(_\{[^{}]+\}|_[A-Za-z0-9]|\^\{[^{}]+\}|\^[A-Za-z0-9])"
)


def _display_symbol(source: str) -> str:
    return re.sub(
        r"\\([A-Za-z]+)",
        lambda match: _LATEX_COMMANDS.get(match.group(1), match.group(0)),
        source,
    )


def _write_math_symbol(cell: Any, source: str) -> None:
    """Write a compact LaTeX-like symbol as real Word sub/superscript runs.

    A hidden source run makes a later import lossless while keeping the document's
    visible text clean and properly formatted.
    """
    cell.text = ""
    paragraph = cell.paragraphs[0]
    if not source:
        return
    display = _display_symbol(source)
    position = 0
    for match in _SCRIPT_PATTERN.finditer(display):
        if match.start() > position:
            paragraph.add_run(display[position:match.start()])
        token = match.group(0)
        contents = token[2:-1] if token[1] == "{" else token[1:]
        run = paragraph.add_run(contents)
        if token.startswith("_"):
            run.font.subscript = True
        else:
            run.font.superscript = True
        position = match.end()
    if position < len(display):
        paragraph.add_run(display[position:])

    encoded = base64.urlsafe_b64encode(source.encode("utf-8")).decode("ascii")
    source_run = paragraph.add_run(_SYMBOL_SOURCE_PREFIX + encoded)
    source_run.font.hidden = True


def _word_type(item: dict[str, Any]) -> str:
    data_type = str(item.get("dataType", ""))
    if data_type.endswith("Array"):
        base = data_type[:-5]
        return f"{int(item.get('elementCount', 0))}×{base.lower()}"
    return {"Boolean": "布尔", "Enum": "枚举", "BitField": "位域"}.get(
        data_type, data_type.lower())


def _data_description(item: dict[str, Any]) -> str:
    parts: list[str] = []
    unit = str(item.get("unit") or "").strip()
    if unit:
        parts.append(f"单位：{unit}")
    description = str(item.get("description") or "").strip()
    if description:
        parts.append(description)
    mapping = item.get("enumMapping") or {}
    if mapping:
        values = "；".join(f"{key}={value}" for key, value in mapping.items())
        parts.append(f"对查值：{values}")
    if int(item.get("bitWidth") or 0) > 0 and not item.get("isDerivedBitField"):
        parts.append(f"取位起点 D{int(item.get('streamBit', 7))}；位宽 {int(item['bitWidth'])}")
    if item.get("endianness") == "LittleEndian":
        parts.append("字节序 LittleEndian")
    if item.get("bitNumbering") in {"LSB0", "MSB0"}:
        parts.append("位序 " + item["bitNumbering"])
    return "；".join(parts)


def _calculation_method(item: dict[str, Any]) -> str:
    export_method = str(item.get("_exportCalculationMethod") or "").strip()
    if export_method:
        return export_method
    sign_id = str(item.get("signTelemetryId") or "").strip()
    sign_note = f"；符号由 {sign_id} 决定（0 正、非 0 负）" if sign_id else ""
    formula = item.get("formula") or {}
    expression = str(formula.get("expression") or "").strip()
    if expression:
        for key, value in (formula.get("parameters") or {}).items():
            if isinstance(value, (int, float)):
                expression = re.sub(rf"(?<![A-Za-z0-9_]){re.escape(key)}(?![A-Za-z0-9_])",
                                    "(" + format(value, ".17g") + ")", expression)
        return expression + sign_note
    formula_type = str(formula.get("type") or "")
    if formula_type == "Direct":
        return "raw"
    if formula_type == "Linear":
        parameters = formula.get("parameters") or {}
        k = format(float(parameters.get("k", 1)), ".17g")
        b = float(parameters.get("b", 0))
        return f"raw * {k} {'+' if b >= 0 else '-'} {format(abs(b), '.17g')}"
    type_names = {
        "Polynomial": "多项式",
        "PiecewiseLinear": "分段线性",
        "LookupTable": "查找表",
        "CustomRegisteredFunction": "注册函数",
    }
    if formula_type in type_names:
        parameters = json.dumps(formula.get("parameters") or {}, ensure_ascii=False,
                                separators=(",", ":"))
        return f"{type_names[formula_type]}：{parameters}"
    if item.get("isDerivedBitField") and item.get("sourceFieldId"):
        low = int(item.get("bitLsb", 0))
        width = int(item.get("bitWidth", 0))
        if width > 0:
            high = low + width - 1
            suffix = f"D{high}" if high == low else f"D{high}D{low}"
            signed_note = "，按该位宽补码解释" if item.get("bitFieldSigned") else ""
            return f"提取 {item['sourceFieldId']} 的 {suffix}{signed_note}{sign_note}"
    scale = item.get("scale")
    bias = float(item.get("bias") or 0)
    if scale is not None and (float(scale) != 1 or bias != 0):
        sign = "+" if bias >= 0 else "-"
        return f"raw * {scale} {sign} {abs(bias)}{sign_note}"
    return "raw" + sign_note


def _bit_range_label(item: dict[str, Any]) -> str:
    low = int(item.get("bitLsb", 0))
    width = max(1, int(item.get("bitWidth", 1)))
    high = low + width - 1
    return f"D{high}" if high == low else f"D{high}-D{low}"


def _bitfield_detail(item: dict[str, Any]) -> str:
    name = str(item.get("name") or "").strip() or str(item.get("id") or "").strip()
    description = str(item.get("description") or "").strip()
    if description in {"十进制", name}:
        description = ""
    mapping = item.get("enumMapping") or {}
    extras: list[str] = []
    if description:
        extras.append(description)
    if mapping:
        extras.append("，".join(f"{key}={value}" for key, value in mapping.items()))
    return f"{_bit_range_label(item)}：{name}" + (f"，{'，'.join(extras)}" if extras else "")


def _bitfield_byte_bounds(item: dict[str, Any]) -> tuple[int, int] | None:
    positions = str((item.get("legacy") or {}).get("ParaPos") or "")
    bytes_found = [int(match.group(1)) for match in re.finditer(
        r"(?:^|[,;；])\s*(\d+)(?:\.\d+)?", positions)]
    if bytes_found:
        return min(bytes_found), max(bytes_found) + 1
    try:
        start = int(item.get("streamPosition", -1))
        length = int(item.get("declaredLength", -1))
    except (TypeError, ValueError):
        return None
    return (start, start + length) if start >= 0 and length > 0 else None


def _merged_bitfield_parent(source_id: str, children: list[dict[str, Any]],
                            explicit: dict[str, Any] | None) -> dict[str, Any]:
    parent = dict(explicit or children[0])
    bounds = [bound for item in children if (bound := _bitfield_byte_bounds(item))]
    start = min((bound[0] for bound in bounds), default=int(parent.get("streamPosition", 0)))
    end = max((bound[1] for bound in bounds), default=start + int(parent.get("declaredLength", 1)))
    logical_bits = max(int(item.get("bitLsb", 0)) + max(1, int(item.get("bitWidth", 1)))
                       for item in children)
    length = max(end - start, (logical_bits + 7) // 8)
    names = [str(item.get("name") or "").strip() for item in children
             if str(item.get("name") or "").strip()]
    common_name = os.path.commonprefix(names).rstrip(" _-：:") if names else ""
    if explicit:
        parent_name = str(explicit.get("name") or "").strip() \
            or str(explicit.get("sourceFieldName") or "").strip()
    else:
        parent_name = str(children[0].get("sourceFieldName") or "").strip() \
            or common_name
    parent.update({
        "id": source_id,
        "name": parent_name or source_id,
        "dataType": "BitField",
        "streamPosition": start,
        "declaredLength": length,
        "elementCount": 1,
        "elementLength": length,
        "sourceSymbol": str((explicit or {}).get("sourceSymbol") or "").strip(),
        "sourceOrder": min(int(item.get("sourceOrder", 0)) for item in children),
        "description": "；".join(_bitfield_detail(item) for item in
                                 sorted(children, key=lambda value: int(value.get("bitLsb", 0)),
                                        reverse=True)),
        "enumMapping": {},
        "isDerivedBitField": False,
        "_exportCalculationMethod": "按位提取（" + "；".join(
            _bit_range_label(item) for item in
            sorted(children, key=lambda value: int(value.get("bitLsb", 0)), reverse=True)
        ) + "）",
    })
    parent.pop("formula", None)
    parent.pop("sourceFieldId", None)
    parent.pop("bitLsb", None)
    parent.pop("bitWidth", None)
    return parent


def _merge_bitfields_for_export(telemetry: list[dict[str, Any]]) -> list[dict[str, Any]]:
    groups: OrderedDict[str, list[dict[str, Any]]] = OrderedDict()
    explicit = {str(item.get("id") or "").strip(): item for item in telemetry
                if not item.get("isDerivedBitField")}
    for item in telemetry:
        source_id = str(item.get("sourceFieldId") or "").strip()
        if item.get("isDerivedBitField") and source_id:
            groups.setdefault(source_id, []).append(item)

    merged: list[dict[str, Any]] = []
    emitted: set[str] = set()
    for item in telemetry:
        source_id = str(item.get("sourceFieldId") or "").strip()
        parent_id = source_id if item.get("isDerivedBitField") else str(item.get("id") or "").strip()
        if parent_id in groups:
            if parent_id not in emitted:
                merged.append(_merged_bitfield_parent(
                    parent_id, groups[parent_id], explicit.get(parent_id)))
                emitted.add(parent_id)
            continue
        merged.append(item)
    return merged


def export_protocol(input_json: str | Path, output_docx: str | Path) -> None:
    if Path(output_docx).suffix.lower() == ".xls":
        try:
            from word_bridge.legacy_xls_exporter import export_legacy_xls
        except ImportError:
            from .legacy_xls_exporter import export_legacy_xls
        export_legacy_xls(input_json, output_docx)
        return
    source = Path(input_json)
    if not source.is_file():
        raise FileNotFoundError(f"Protocol JSON file not found: {source.resolve()}")
    protocol = json.loads(source.read_text(encoding="utf-8"))
    telemetry = protocol.get("telemetry")
    if not isinstance(telemetry, list):
        raise ValueError("protocol.telemetry must be an array")
    grouped: OrderedDict[str, list[dict[str, Any]]] = OrderedDict()
    for item in _merge_bitfields_for_export(telemetry):
        grouped.setdefault(str(item.get("subsystem") or "未分类"), []).append(item)

    document = Document()
    document.add_heading(str(protocol.get("protocolName") or "遥测协议"), 0)
    document.add_paragraph(f"协议版本：{protocol.get('protocolVersion', '')}")
    document.add_paragraph(f"来源：{protocol.get('sourceDocument', source.name)}")
    headers = ["序号", "编号", "名称", "数学符号", "位数", "长度", "类型",
               "当量", "数据说明", "计算方法"]
    for section_index, (subsystem, items) in enumerate(grouped.items(), start=1):
        document.add_heading(f"{section_index} {subsystem}", level=1)
        table = document.add_table(rows=1, cols=len(headers))
        table.style = "Table Grid"
        for index, header in enumerate(headers):
            table.rows[0].cells[index].text = header
        for item in items:
            scale = item.get("scale")
            values = [item.get("sourceOrder", 0), item.get("id", ""), item.get("name", ""),
                      item.get("sourceSymbol", ""), item.get("streamPosition", ""),
                      item.get("declaredLength", ""), _word_type(item),
                      "" if scale is None else scale, _data_description(item),
                      _calculation_method(item)]
            cells = table.add_row().cells
            for index, value in enumerate(values):
                if index == 3:
                    _write_math_symbol(cells[index], str(value))
                else:
                    cells[index].text = str(value)
    Path(output_docx).parent.mkdir(parents=True, exist_ok=True)
    document.save(str(output_docx))
