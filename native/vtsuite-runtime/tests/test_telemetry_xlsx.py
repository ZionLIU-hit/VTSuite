"""Offline bridge checks. Run with the packaged python.exe -B or Python + lxml."""
import json
import sys
import subprocess
import tempfile
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tm" / "tools"))
from word_bridge import telemetry_xlsx as tm
from word_bridge import testing_excel as excel


def write(path, rows, headers=tm.LEGACY_HEADERS):
    excel.write_workbook(path, [("测试", [18] * len(headers), [headers, *rows], False)])


def check_extended_template(root):
    book = root / "新版.xlsx"
    doc = root / "新版.json"
    headers = ("符号", "参数代号", "参数名称", "参数", "设备代号", "设备名称", "起始位", "长度",
               "公式", "公式系数", "数据类型", "单位", "精度", "正常值范围", "缺省显示类型",
               "物理意义", "条件", "字节顺序")
    data = [
        ["a", "TM001", "供电状态", "sc", "1_SC", "单元", 0, 0.125, "Func001", "/", "无符号整数",
         "/", "", "/", "显示物理意义", "0:未加电；1:已加电"],
        ["b", "TM002", "温度", "sc", "1_SC", "", 8, 2, "Func007", "0.1", "补码整数_2字节",
         "℃", 3, "[-40,85]", "十进制", "/", "a == 1", "Intel"],
        ["c", "TM003", "采样", "", "", "", 24, 3, "Func002", "/", "补码整数_3字节",
         "/", "", "/", "十进制", "/", "TM002 >= -30", "大端序"],
    ]
    write(book, data, headers)
    draft = tm.import_xlsx(book)
    assert not draft["issues"], draft["issues"]
    assert tuple(draft["tables"][0]["headers"]) == headers
    protocol = draft["protocol"]
    a, b, c = protocol["telemetry"]
    assert a["id"] == "TM001" and a["sourceSymbol"] == "a" and a["bitWidth"] == 1
    assert "decodeCondition" not in a and "payloadByteOrderOverride" not in a
    assert a["enumMapping"] == {"0": "未加电", "1": "已加电"}
    assert b["satelliteAttributes"]["xlsx"] == {"参数": "sc", "设备代号": "1_SC", "精度": "3"}
    assert b["decodeCondition"] == {"kind": "criterion", "telemetryId": "TM001", "operator": "=", "value": "1"}
    assert b["endianness"] == "LittleEndian" and b["payloadByteOrderOverride"] == "little"
    assert c["endianness"] == "BigEndian" and c["payloadByteOrderOverride"] == "big"
    assert c["decodeCondition"]["value"] == "-30" and c["decodeCondition"]["operator"] == ">="
    # A reference must still be readable outside VTSuite without its hidden metadata.
    compound = {"kind": "all", "children": [b["decodeCondition"], c.pop("decodeCondition")]}
    protocol["conditionDefinitions"] = {"ref1": compound}
    protocol["telemetryModel"] = {"packets": [{"id": "P1", "byte_order": "little"}]}
    a["packetBindings"] = c["packetBindings"] = [{"packetId": "P1"}]
    c["conditionRef"] = "ref1"
    doc.write_text(json.dumps(protocol), encoding="utf8")
    tm.export_xlsx(doc, book)
    assert tm.import_xlsx(book)["protocol"] == protocol
    (_, visible), (_, hidden) = excel.read_xlsx(book, "")
    cells = [row["cells"] for row in visible]
    assert tuple(cells[0]) == headers
    assert cells[1][-1] == "小端"  # Inherited from packet, c overrides it.
    assert cells[2][-2:] == ["TM001 = 1", "小端"] and cells[3][-1] == "大端"
    assert json.loads(cells[3][-2]) == compound
    write(book, cells[1:], headers)
    _, reread_b, reread_c = tm.import_xlsx(book)["protocol"]["telemetry"]
    assert reread_b["decodeCondition"] == b["decodeCondition"] and reread_c["decodeCondition"] == compound
    assert reread_b["sourceSymbol"] == "b" and reread_b["payloadByteOrderOverride"] == "little"
    cells[2][0], cells[2][-2], cells[2][-1] = "sensor", "", "Motorola"
    cells[3][-2], cells[3][-1] = "sensor != 2", ""
    excel.write_workbook(book, [
        ("测试", [18] * len(headers), cells, False),
        (tm._META, [18, 18], [row["cells"] for row in hidden], True),
    ])
    _, updated_b, updated_c = tm.import_xlsx(book)["protocol"]["telemetry"]
    assert "decodeCondition" not in updated_b and updated_b["payloadByteOrderOverride"] == "big"
    assert updated_b["sourceSymbol"] == "sensor" and updated_b["endianness"] == "BigEndian"
    assert updated_c["decodeCondition"] == {"kind": "criterion", "telemetryId": "TM002", "operator": "!=", "value": "2"}
    assert "conditionRef" not in updated_c and "payloadByteOrderOverride" not in updated_c
    # Recognize columns by name if optional metadata is absent or fields were moved.
    subset = [1, 2, 0, 6, 7, 8, 9, 10, 11, 13, 14, 15, 17, 16]
    write(book, [[r[i] for i in subset] for r in cells[1:]], [headers[i] for i in subset])
    compact = tm.import_xlsx(book)
    assert not compact["issues"], compact["issues"]
    assert compact["protocol"]["telemetry"][2]["decodeCondition"] == updated_c["decodeCondition"]
    data[1][-1] = "unknown"
    data[2][-2] = "broken condition"
    write(book, data, headers)
    draft = tm.import_xlsx(book)
    assert draft["statistics"]["error_count"] == 2
    assert [r["id"] for r in draft["protocol"]["telemetry"]] == ["TM001"]


def run(root):
    check_extended_template(root)
    book = root / "重读.xlsx"
    write(book, [
        ["0001", "开关", 0, 0.125, "Func001", "/", "无符号整数", "/", "/", "对查值", "0:未加电 1：加电"],
        ["A2", "位域", 7, 0.375, "func15", "1,2", "补码整数", "℃", "[-1,3]", "十进制", "0:初始。1:执行；2:结束"],
        ["A3", "双字节", 16, 2, "/", "/", "补码整数_2 字节"],
        ["A4", "三字节", 32, 3, "Func007", "0.1", "补码整数_3字节"],
        ["A5", "四字节", 56, 4, "/", "/", "补码整数_4字节"],
    ])
    draft = tm.import_xlsx(book)
    assert not draft["issues"], draft["issues"]
    rows = draft["protocol"]["telemetry"]
    assert rows[0]["id"] == "0001" and rows[0]["streamBit"] == 7 and rows[0]["bitWidth"] == 1
    assert rows[0]["enumMapping"] == {"0": "未加电", "1": "加电"}
    assert rows[1]["streamBit"] == 0 and rows[1]["bitWidth"] == 3 and rows[1]["bitLsb"] == 6
    assert rows[1]["sourceFunction"] == "func15" and rows[1]["sourceCoefficient"] == "1,2"
    assert rows[1]["enumMapping"]["2"] == "结束" and rows[1]["normalRange"] == "[-1,3]"
    assert [r["dataType"] for r in rows[2:]] == ["Int16", "Int32", "Int32"]
    assert rows[3]["declaredLength"] == 3 and rows[3]["bitWidth"] == 24

    doc = root / "protocol.json"
    metadata = {"schemaVersion": "2.0", "protocolName": "协议", "notes": "abc " * 16000}
    fields = [
        {"id": "TM1", "name": "测试项", "streamPosition": 0, "declaredLength": 3, "dataType": "Int32",
         "bitWidth": 24, "packetBindings": [{"packetId": "P1"}], "endianness": "LittleEndian",
         "conversion": {"formula": {"type": "Linear", "parameters": {"k": 2, "b": -1}}}},
        {"id": "TM2", "name": "状态", "streamPosition": 3, "dataType": "UInt8", "unit": "m",
         "declaredLength": 1, "positions": [{"byteOffset": 3, "bit": 4}, {"byteOffset": 3, "bit": 0}],
         "sourceFunction": "func15", "sourceCoefficient": "K1", "enabled": False,
         "availability": "conversion_unresolved", "conversion": {"outputType": "Float64"}},
    ]
    doc.write_text(json.dumps({**metadata, "telemetry": fields}), encoding="utf-8")
    tm.export_xlsx(doc, book)
    with zipfile.ZipFile(book) as archive:
        assert b'state="hidden"' in archive.read("xl/workbook.xml")
    (_, visible), (_, hidden) = excel.read_xlsx(book, "")
    assert visible[0]["cells"] == list(tm.HEADERS)
    assert visible[1]["cells"][8:14] == ["Func0010", "2,-1", "补码整数_3字节", "/", "", "/"]
    assert visible[2]["cells"][6:10] == ["27", "0.25", "func15", "K1"]
    original = tm.import_xlsx(book)["protocol"]
    assert original["notes"] == metadata["notes"]
    for item, restored in zip(fields, original["telemetry"]):
        for key, value in item.items():
            assert restored[key] == value, key

    # Previously exported 11-column sheets still carry settings via hidden metadata.
    excel.write_workbook(book, [
        ("旧版", [18] * 11, [tm.LEGACY_HEADERS, *(tm._core_cells(field) for field in fields)], False),
        (tm._META, [18, 18], [row["cells"] for row in hidden], True),
    ])
    assert tm.import_xlsx(book)["protocol"] == original

    visible[2]["cells"][8:10] = ["Func007", "2"]
    visible[1]["cells"][2] = "新名称"
    visible[1]["cells"][11:14] = ["kPa", "", "0~100"]
    excel.write_workbook(book, [
        ("测试", [18] * len(tm.HEADERS), [visible[i]["cells"] for i in (0, 2, 1)], False),
        (tm._META, [18, 18], [row["cells"] for row in hidden], True),
    ])
    rows = tm.import_xlsx(book)["protocol"]["telemetry"]
    assert rows[0]["sourceFunction"] == "Func007" and rows[0]["sourceCoefficient"] == "2"
    assert "enabled" not in rows[0] and rows[0]["_compileSourceFunction"] is True
    assert rows[0]["conversion"] == {"outputType": "Float64"}
    assert rows[1]["name"] == "新名称" and rows[1]["unit"] == "kPa" and rows[1]["normalRange"] == "0~100"
    assert rows[1]["packetBindings"] == fields[0]["packetBindings"]

    write(book, [["A", "错误长度", 0, "0.14", "", "", "无符号整数"],
                 ["B", "错误类型", 8, "3", "", "", "补码整数_2字节"],
                 ["C", "正常", 8, 1, "", "", "无符号整数"],
                 ["C", "重复", 16, 1, "", "", "无符号整数"]])
    draft = tm.import_xlsx(book)
    assert draft["statistics"]["error_count"] == 3 and draft["statistics"]["telemetry_count"] == 1
    # Text escaping and Unicode must survive the streaming worksheet boundary.
    names = ["A&B <采样>", "字段\r\n名称", "  保留空白  ", "=2+2", "😀字节"]
    write(book, [[f"TM{i}", names[i % len(names)], i * 8, 1] for i in range(260)])
    with zipfile.ZipFile(book) as archive:
        assert archive.testzip() is None
    (_, visible), = excel.read_xlsx(book, "")
    assert len(visible) == 261
    assert all(visible[i+1]["cells"][1] == names[i % len(names)].strip() for i in range(260))
    for invalid in ("bad\x00text", "😀" * 16384):
        try:
            write(book, [["T", invalid]])
        except ValueError:
            pass
        else:
            raise AssertionError("invalid XML / oversized cell accepted")

    # Exactly one response per input, even for a failed export. EOF closes the worker.
    copies = [root / "分包一.xlsx", root / "分包二.xlsx"]
    requests = [{"input": str(doc), "output": str(copy)} for copy in copies]
    requests.insert(1, {"input": str(root / "missing.json"), "output": str(book)})
    worker = subprocess.run(
        [sys.executable, "-B", str(Path(tm.__file__).with_name("main.py")), "protocol-xlsx-worker"],
        input="".join(json.dumps(r) + "\n" for r in requests).encode(), capture_output=True,
        check=True, timeout=30,
    )
    assert [json.loads(line)["ok"] for line in worker.stdout.splitlines()] == [True, False, True]
    for copy in copies:
        assert tm.import_xlsx(copy)["protocol"]["notes"] == metadata["notes"]
        with zipfile.ZipFile(copy) as archive:
            assert b'autoFilter ref="A1:R3"' in archive.read("xl/worksheets/sheet1.xml")
            assert b'state="hidden"' in archive.read("xl/workbook.xml")

    # The shared reader/writer must keep the existing testing workbook intact.
    excel.export_xlsx(book, [["=1+1", "内容", "0"]])
    (sheet, content), = excel.read_xlsx(book, "")
    assert sheet == "测试细则" and content[0]["cells"] == list(excel.HEADERS)
    assert content[1]["cells"] == ["=1+1", "内容", "0"] and not content[1]["invalid_columns"]


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        run(Path(directory))
    print("Telemetry XLSX bridge tests passed")
