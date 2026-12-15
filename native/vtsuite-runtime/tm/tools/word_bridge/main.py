"""Offline telemetry protocol bridge; algorithms pinned from VTM 1.9.0."""
from __future__ import annotations
import argparse
import json
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

def _export_workbooks() -> int:
    """One temporary workbook per line, served by the native packet exporter."""
    from word_bridge.telemetry_xlsx import export_xlsx
    for line in sys.stdin.buffer:
        try:
            request = json.loads(line)
            export_xlsx(request["input"], request["output"])
            print('{"ok":true}', flush=True)
        except Exception as error:
            print(json.dumps({"ok": False, "message": str(error)}), flush=True)
    return 0


def main() -> int:
    if sys.argv[1:] == ["protocol-xlsx-worker"]:
        return _export_workbooks()

    parser = argparse.ArgumentParser(description="VTSuite telemetry protocol bridge")
    parser.add_argument("command", choices=["protocol-import", "protocol-xls-import", "protocol-export", "protocol-xls-export",
                                            "protocol-xlsx-import", "protocol-xlsx-export"])
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    try:
        if args.command.endswith("-import"):
            if Path(args.input).suffix.lower() == ".xlsx":
                from word_bridge.telemetry_xlsx import import_xlsx
                draft = import_xlsx(args.input)
            elif args.command == "protocol-import":
                from word_bridge.protocol_importer import import_protocol
                draft = import_protocol(args.input)
            else:
                from word_bridge.legacy_xls_importer import import_legacy_xls
                draft = import_legacy_xls(args.input)
            # Keep the XLSX/XLS path independent of the DOCX parser and renderer.
            Path(args.output).write_text(json.dumps(draft, ensure_ascii=False, indent=2), encoding="utf-8")
            print(json.dumps(draft["statistics"], ensure_ascii=False))
        elif Path(args.output).suffix.lower() == ".xlsx":
            from word_bridge.telemetry_xlsx import export_xlsx
            export_xlsx(args.input, args.output)
        elif args.command == "protocol-export":
            from word_bridge.protocol_exporter import export_protocol
            export_protocol(args.input, args.output)
        else:
            from word_bridge.legacy_xls_exporter import export_legacy_xls
            export_legacy_xls(args.input, args.output)
        return 0
    except Exception as error:
        print(json.dumps({"code": "PROTOCOL_BRIDGE_FAILED", "message": str(error)}, ensure_ascii=False), file=sys.stderr)
        return 1
if __name__ == "__main__":
    raise SystemExit(main())
