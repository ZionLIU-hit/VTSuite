"""Compare native previews with two pure methods from the offline 20241113 controller.

After building tests/zlq-parity with CMake, put Qt's bin directory on PATH and run
python tests/zlq-parity/compare-main.py --probe BUILD/vtsuite_wire_preview.exe --source CONTROLLER_ROOT --rcvar
No controller executable, dependency or device connection is used.
"""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import xml.etree.ElementTree as ET


EXPECTED = {
    "PackageDataSendKZBtnIintData": "6b2c55739573c298cd9de59ac1e32e549879212d71ba16730bbcdd6e78128f0c",
    "PackageDataSendKZTwo": "76fcdbcdf38e6f8df4852b9e93e103df1f03495c935562a34af8780ef1621aae",
}
HARNESS = """
using System;
class Reference {
    static void Main() {
        string line;
        while ((line = Console.ReadLine()) != null) {
            string[] parts = line.Split(' ');
            string hex = parts[1];
            byte[] data = new byte[hex.Length / 2];
            for (int i = 0; i < data.Length; i++)
                data[i] = Convert.ToByte(hex.Substring(i * 2, 2), 16);
            byte[] wire;
            if (parts[0] == "dms")
                wire = PackageDataSendKZTwo(data, 0, 17, 4, 0, 0, 0, 1, 1, 5459, 32);
            else
                wire = PackageDataSendKZBtnIintData(data, 0, 0, 0, 0, 0, int.Parse(parts[2]),
                    int.Parse(parts[3]), int.Parse(parts[4]), int.Parse(parts[5]), int.Parse(parts[6]));
            Console.WriteLine(BitConverter.ToString(wire).Replace("-", "").ToLowerInvariant());
        }
    }
"""


def compile_reference(source, work, csc):
    code = (source / "com.sunwise.utils/ByteUtil.cs").read_text(encoding="utf-8-sig")
    methods = []
    for name, digest in EXPECTED.items():
        match = re.search(r"^        public static byte\[\] " + name + r"\(.*?^        }", code, re.M | re.S)
        if not match or sha256(match[0].encode()).hexdigest() != digest:
            raise ValueError(f"Review {name} before compiling a different controller revision")
        methods.append(match[0])
    harness = work / "reference.cs"
    harness.write_text(HARNESS + "\n".join(methods) + "\n}", encoding="utf-8-sig")
    exe = work / "reference.exe"
    subprocess.run([csc, "/nologo", "/warn:0", "/out:" + str(exe), harness], check=True)
    return exe


def cases(settings):
    # Expected calls come from the main controller, independently of the JSON file.
    # The first two routes are always the legacy ZLQ and DMS previews.
    yield "ZLQ", "001104", "", False
    yield "DMS", "", "", False
    prefixes = {"001104", "001101", "000301"}
    nodes = {"VXWORK", "VXWORKB", "VXWORKBB", "VXWORKC"}
    for route in settings["controlRoutes"]:
        if "controlDefaults" in route:
            prefix = route["controlPrefixHex"]
            prefixes.remove(prefix)
            if route["controlNode"] != "VXWORKBB" or route["controlSplit994"] is not False:
                raise ValueError("Unexpected file injection node or split policy")
            yield prefix, prefix, "", False
        else:
            node = route["controlNode"]
            nodes.remove(node)
            if "controlSplit994" in route:
                raise ValueError("Generic routes must inherit the command split policy")
            yield node, "", "", True
    if prefixes or nodes:
        raise ValueError(f"Missing routes: {prefixes}, {nodes}")
    # A synthetic framing regression case, separate from the supplied presets.
    settings["controlRoutes"].append(dict(
        interfaceName="Split with header and trailer", controlNode="VXWORKBB",
        host="127.0.0.1", port=50006, mode="simulation", enabled=True,
        controlSplit994=True, controlPrefixHex="001104", controlSuffixHex="AA55",
    ))
    yield "synthetic", "001104", "aa55", True


def oracle_lines(case, raw):
    name, prefix, suffix, split = case
    if name == "DMS":
        return ["dms " + raw.hex()]
    data = bytes.fromhex(prefix) + raw + bytes.fromhex(suffix)
    if not split:
        return [f"single {data.hex()} 5459 1 1 32 0"]
    # Same 994-byte chunks and 1-based packet numbers as SzHelper.cs.
    chunks = [data[i:i + 994] for i in range(0, len(data), 994)]
    return [f"split {chunk.hex()} {0x1234} {len(chunks)} {i} {0x5678} {0x9a}"
            for i, chunk in enumerate(chunks, 1)]


def run(command, lines):
    output = subprocess.run(command, input=("\n".join(lines) + "\n").encode("ascii"),
                            stdout=subprocess.PIPE, check=True)
    return output.stdout.decode("ascii").splitlines()


def compare_variables(args, oracle, settings, config, scenarios):
    xml = args.source / "sunwise.mc/bin/Debug/Config/XFC项目/OtherVariablesConfig.xml"
    indices = {case[0]: i for i, case in enumerate(scenarios)}
    # The sole 00 00 00 entry has no production preset. Exercise it with a
    # temporary route only, never silently redirect it to RT17.
    indices["000000"] = len(scenarios)
    settings["controlRoutes"].append(dict(
        interfaceName="Test-only zero address", controlNode="VXWORKBB",
        host="127.0.0.1", port=50006, mode="simulation", enabled=True,
        controlSplit994=False, controlPrefixHex="000000",
        controlDefaults=dict(function_id=5459, interface_id=32, unit_id=0),
    ))
    config.write_text(json.dumps(settings), encoding="utf-8")
    counts = {"001104": 0, "001101": 0, "000301": 0, "000000": 0}
    inputs, requests = [], []
    for row in ET.parse(xml).findall("./RCVars/RCVar"):
        prefix = bytes(int(row.attrib[k]) for k in ("Bus", "RtAddr", "SaAddr")).hex()
        if row.get("IsHighLowChange") != "否":
            raise ValueError("Byte swap requested by controller configuration")
        raw = bytes.fromhex(row.attrib["VarValue"])
        counts[prefix] += 1
        inputs.append(f"{indices[prefix]}:{raw.hex()}")
        requests.extend(oracle_lines((prefix, prefix, "", False), raw))
    if sum(counts.values()) != 1613:
        raise ValueError("Expected 1613 RCVar entries from the 20241113 reference")
    actual = run([args.probe, "--settings", config], inputs)
    reference = run([oracle], requests)
    if len(actual) != len(inputs):
        raise AssertionError("Missing RCVar preview results")
    for i, (row, frame) in enumerate(zip(actual, reference, strict=True), 1):
        if json.loads(row) != [[frame]]:
            raise AssertionError(f"RCVar #{i}: differing frame")
    return counts


def compare(args, work):
    oracle = compile_reference(args.source, work, args.csc)
    settings = json.loads(args.interfaces.read_text(encoding="utf-8-sig"))
    scenarios = list(cases(settings))
    config = work / "routes.json"
    config.write_text(json.dumps(settings), encoding="utf-8")
    samples = [bytes.fromhex("1601c0000005000300010105"), bytes.fromhex("001104aa")]
    for size in (1, 227, 228, 229, 256, 988, 989, 990, 993, 994, 995, 1987, 1988, 1989, 4096):
        samples.append(bytes((31 * i + 7) % 256 for i in range(size)))
    actual = run([args.probe, "--settings", config], (raw.hex() for raw in samples))
    requests = [oracle_lines(case, raw) for raw in samples for case in scenarios]
    expected = iter(run([oracle], (line for group in requests for line in group)))
    counts = {case[0]: 0 for case in scenarios}
    for raw, row in zip(samples, actual, strict=True):
        for case, frames in zip(scenarios, json.loads(row), strict=True):
            name = case[0]
            wanted = [next(expected) for _ in oracle_lines(case, raw)]
            if frames != wanted:
                raise AssertionError(f"{name}, {len(raw)} bytes: native frame(s) differ from main controller")
            counts[name] += len(frames)
    if next(expected, None) is not None:
        raise AssertionError("Unused oracle output")
    result = {"inputSizes": [len(raw) for raw in samples], "matchedFrames": counts, "total": sum(counts.values())}
    if args.rcvar:
        result["matchedRCVar"] = compare_variables(args, oracle, settings, config, scenarios)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--probe", required=True, type=Path)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--rcvar", action="store_true", help="Also compare all XFC RCVar entries offline")
    parser.add_argument("--interfaces", type=Path, default=Path(__file__).resolve().parents[2]
                        / "examples/telecommand/closed-loop-interfaces.json")
    parser.add_argument("--csc", type=Path, default=Path(os.environ.get("SystemRoot", "C:/Windows"))
                        / "Microsoft.NET/Framework64/v4.0.30319/csc.exe")
    with tempfile.TemporaryDirectory() as temp:
        compare(parser.parse_args(), Path(temp))
