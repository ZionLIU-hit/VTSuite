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


def write(path, rows):
    excel.write_workbook(path, [("测试", [18] * 11, [tm.HEADERS, *rows], False)])


def run(root):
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
    assert visible[1]["cells"][4:9] == ["Func0010", "2,-1", "补码整数_3字节", "/", "/"]
    assert visible[2]["cells"][2:6] == ["27", "0.25", "func15", "K1"]
    original = tm.import_xlsx(book)["protocol"]
    assert original["notes"] == metadata["notes"]
    for item, restored in zip(fields, original["telemetry"]):
        for key, value in item.items():
            assert restored[key] == value, key

    visible[2]["cells"][4:6] = ["Func007", "2"]
    visible[1]["cells"][1] = "新名称"
    visible[1]["cells"][7:9] = ["kPa", "0~100"]
    excel.write_workbook(book, [
        ("测试", [18] * 11, [visible[i]["cells"] for i in (0, 2, 1)], False),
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
            assert b'autoFilter ref="A1:K3"' in archive.read("xl/worksheets/sheet1.xml")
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
