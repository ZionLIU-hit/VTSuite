"""Compare native previews with two pure methods from the offline 20241113 controller.

After building tests/zlq-parity with CMake, put Qt's bin directory on PATH and run
python tests/zlq-parity/compare-main.py --probe BUILD/vtsuite_wire_preview.exe --source CONTROLLER_ROOT --rcvar
To verify an indexed command set, pass --library COMMANDS_DIRECTORY_OR_ZIP.
Optionally pass --baseline ORIGINAL_ZIP to check the reorganization by source ID.
For a v3 --split-catalog, first generate a new --interfaces file with:
node --import tsx tests/zlq-parity/project-routes.ts SIMULATION.json OUTPUT.json
No controller executable, dependency or device connection is used.
"""

import argparse
from collections import Counter
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from zipfile import ZipFile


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
        if (route.get("standardEnvelope", "sunwise_control") != "sunwise_control"
                or route.get("targetType", "standard") != "standard"
                or route.get("wrapStandard", True) is not True):
            raise ValueError("Expected a standard route using the main-control envelope")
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


def check_split_catalog(document, routes):
    """Make sure the sampled routes refer to the addresses and rules in the shipped split file."""
    version = document.get("schemaVersion")
    if version not in (2, 3):
        raise ValueError("Expected v2 or v3 endpoint/envelope settings")
    if version == 3 and any("targetType" in entry or "target_type" in entry
                            for entry in document["endpoints"] + document["envelopes"]):
        raise AssertionError("A v3 catalog must not retain a command family selector")
    endpoints = {entry["controlNode"]: entry for entry in document["endpoints"]}
    profiles = {entry.get("controlPrefixHex"): entry for entry in document["envelopes"]}
    if (len(document["endpoints"]) != 4 or len(endpoints) != 4
            or len(document["envelopes"]) != 4 or set(profiles) != {None, "001104", "001101", "000301"}):
        raise ValueError("Unexpected endpoint or envelope set")
    expected = {(node, None) for node in endpoints} | {("VXWORKBB", key) for key in profiles if key}
    if len(routes) != len(expected) or {(r["controlNode"], r.get("controlPrefixHex")) for r in routes} != expected:
        raise AssertionError("Duplicate or missing endpoint/envelope samples")
    for route in routes:
        endpoint = endpoints[route["controlNode"]]
        if endpoint["defaultEnvelopeId"] != profiles[None]["id"]:
            raise AssertionError("Indexed commands must use the no-prefix rule by default")
        if any(endpoint[k] != route[k] for k in ("host", "port", "mode", "enabled")):
            raise AssertionError("Split endpoint and resolved route differ")
        profile = profiles[route.get("controlPrefixHex")]
        if (profile["standardEnvelope"] != "sunwise_control" or not profile["wrapStandard"]
                or any(profile.get(k) != route.get(k) for k in
                       ("controlPrefixHex", "controlSuffixHex", "controlDefaults", "controlSplit994"))):
            raise AssertionError("Split envelope and resolved route differ")
    return {"endpoints": len(endpoints), "envelopes": len(profiles), "sampledRoutes": len(routes)}


def attach_model_snapshot(document, settings):
    """Validate the resolved model projection and preserve its exact saved JSON bytes."""
    persisted = settings["persisted"]
    snapshot = settings["interfaceConfigurations"]
    if persisted.get("schemaVersion") != 3 or not persisted.get("revision"):
        raise AssertionError("Missing v3 model settings")
    if persisted["revision"] != snapshot.get("revision"):
        raise AssertionError("Model and runtime revisions differ")
    for key in ("endpoints", "envelopes"):
        if persisted[key] != document[key]:
            raise AssertionError(f"Imported {key} differ from the delivered configuration")
    data = json.dumps(persisted, ensure_ascii=False, indent=2) + "\n"
    if snapshot.get("fileSha256") != sha256(data.encode("utf-8")).hexdigest():
        raise AssertionError("Model file and runtime hashes differ")
    for route in settings["controlRoutes"]:
        if not route.get("interfaceId") or route not in snapshot["routes"]:
            raise AssertionError("Sampled route missing from the runtime projection")
    for route in snapshot["routes"]:
        if route["mode"] != "simulation" or route["host"] != "127.0.0.1":
            raise AssertionError("Only simulation fixtures are allowed")
    settings["modelBytes"] = data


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
    if "modelBytes" in settings:
        # Compare the three real presets with the persisted v3 model. Keep the
        # one synthetic address isolated in the temporary legacy test fixture.
        zero, = (i for i, line in enumerate(inputs) if line.startswith(f"{indices['000000']}:"))
        actual = run([args.probe, "--settings", config, "--projected"], inputs[:zero] + inputs[zero + 1:])
        extra, = run([args.probe, "--settings", config], [inputs[zero]])
        actual.insert(zero, extra)
    else:
        actual = run([args.probe, "--settings", config], inputs)
    reference = run([oracle], requests)
    if len(actual) != len(inputs):
        raise AssertionError("Missing RCVar preview results")
    for i, (row, frame) in enumerate(zip(actual, reference, strict=True), 1):
        if json.loads(row) != [[frame]]:
            raise AssertionError(f"RCVar #{i}: differing frame")
    return counts


def read_library(path):
    """Return verified indexed bytes by source ID. No archive paths are extracted."""
    def read(index_text, fetch):
        manifest = json.loads(index_text)
        if manifest.get("schema_version") != "1.0" or not manifest.get("bins"):
            raise ValueError("Missing indexed BIN manifest")
        records = {}
        for name, entry in manifest["bins"].items():
            key = entry["resource_id"]
            if key in records or not key or not name.lower().endswith(".bin"):
                raise ValueError("Duplicate resource ID or invalid file name")
            data = fetch(name)
            if not data or sha256(data).hexdigest() != entry["main_control_binding"]["sha256"].lower():
                raise ValueError("Indexed library payload hash mismatch")
            records[key] = entry, data
        return records

    if path.is_dir():
        root = path.resolve(strict=True)

        def fetch(name):
            item = (root / name).resolve(strict=True)
            if not item.is_relative_to(root):
                raise ValueError("Invalid source BIN path")
            return item.read_bytes()
        return read((root / "bin-settings.json").read_bytes(), fetch)
    with ZipFile(path) as archive:
        files = [k for k in archive.namelist() if k.endswith("/commands/bin-settings.json")]
        if len(files) != 1:
            raise ValueError("Expected one commands/bin-settings.json")
        base = files[0].removesuffix("bin-settings.json")
        return read(archive.read(files[0]), lambda name: archive.read(base + name))


def compare_library(args, oracle, config, scenarios, work, aliases=False):
    records = read_library(args.aliases if aliases else args.library)
    original = read_library(args.baseline) if args.baseline else records
    if aliases:
        source_ids = json.loads(args.alias_map.read_text(encoding="utf-8-sig"))
        if original.keys() & records.keys():
            raise AssertionError("Alias IDs conflict with the main library")
        original = {key: original[source_id] for key, source_id in source_ids.items()}
    if records.keys() != original.keys():
        raise AssertionError("The source ID set changed")
    routes = {case[0]: i for i, case in enumerate(scenarios)}
    # Stage verified bytes and exact binding objects under safe, short names.
    # Native loads the complete index once through the managed import path.
    directory = work / ("VTC-SW-ABCDEF123457" if aliases else "VTC-SW-ABCDEF123456")
    directory.mkdir()
    inputs, requests, sizes, index = [], [], [], {}
    by_node, by_count = Counter(), Counter()
    split_enabled = 0
    for i, (key, (entry, data)) in enumerate(records.items(), 1):
        baseline, raw = original[key]
        binding = baseline["main_control_binding"]["sunwise_control"]
        if raw != data or binding != entry["main_control_binding"]["sunwise_control"]:
            raise AssertionError(f"Changed binding or payload at BIN #{i}")
        name = f"{i}.bin"
        index[name] = entry
        (directory / name).write_bytes(data)
        node = binding["node"]
        by_node[node] += 1
        inputs.append(f"{routes[node]}:{data.hex()}")
        split = binding.get("split_994", False)
        split_enabled += int(split)
        chunks = [raw[j:j + 994] for j in range(0, len(raw), 994)] if split else [raw]
        by_count[len(chunks)] += 1
        sizes.append(len(chunks))
        for part, chunk in enumerate(chunks, 1):
            requests.append(f"indexed {chunk.hex()} {binding['function_id']} {len(chunks)} {part} "
                            f"{binding['interface_id']} {binding['unit_id']}")
    (directory / "bin-settings.json").write_text(
        json.dumps({"schema_version": "1.0", "bins": index}, ensure_ascii=False), encoding="utf-8")
    native = run([args.probe, "--settings", config, "--library", directory], inputs)
    reference = run([oracle], requests)
    if len(reference) != len(requests):
        raise AssertionError("Incomplete controller output")
    offset = 0
    for i, (row, size) in enumerate(zip(native, sizes, strict=True), 1):
        if json.loads(row) != [reference[offset:offset + size]]:
            raise AssertionError(f"Indexed BIN #{i}: different packet count or bytes")
        offset += size
    result = {"commands": len(inputs), "matchedFrames": offset, "split994": split_enabled,
              "byNode": dict(by_node), "byFrameCount": dict(sorted(by_count.items())),
              "baselineVerified": bool(args.baseline)}
    if aliases:
        result["distinctOriginals"] = len(set(source_ids.values()))
    return result


def compare(args, work):
    oracle = compile_reference(args.source, work, args.csc)
    settings = json.loads(args.interfaces.read_text(encoding="utf-8-sig"))
    split = None
    if args.split_catalog:
        catalog = json.loads(args.split_catalog.read_text(encoding="utf-8-sig"))
        split = check_split_catalog(catalog, settings["controlRoutes"])
        if catalog["schemaVersion"] == 3:
            attach_model_snapshot(catalog, settings)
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
    if split:
        result["splitCatalog"] = split
    if "modelBytes" in settings:
        # Old dynamics-tagged raw BINs must be usable with the same explicit
        # file-injection routes as standard-tagged BINs, without reclassification.
        inputs = [(i, raw) for i, case in enumerate(scenarios) if case[0] in ("001104", "001101", "000301")
                  for raw in samples]
        native = run([args.probe, "--settings", config, "--legacy-dynamics"],
                     (f"{i}:{raw.hex()}" for i, raw in inputs))
        expected = run([oracle], (line for i, raw in inputs for line in oracle_lines(scenarios[i], raw)))
        for (i, raw), row, frame in zip(inputs, native, expected, strict=True):
            if json.loads(row) != [[frame]]:
                raise AssertionError(f"Legacy dynamics BIN on {scenarios[i][0]}, {len(raw)} bytes: wire mismatch")
        result["legacyDynamicsNamedFrames"] = len(inputs)
    if args.library:
        result["indexedLibrary"] = compare_library(args, oracle, config, scenarios, work)
    if args.aliases:
        result["optionalAliases"] = compare_library(args, oracle, config, scenarios, work, aliases=True)
    if args.rcvar:
        result["matchedRCVar"] = compare_variables(args, oracle, settings, config, scenarios)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--probe", required=True, type=Path)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--split-catalog", type=Path, help="Check resolved interfaces against a v2/v3 catalog")
    parser.add_argument("--library", type=Path, help="Indexed commands folder or release ZIP")
    parser.add_argument("--aliases", type=Path, help="Supplemental indexed BIN directory")
    parser.add_argument("--alias-map", type=Path, help="JSON map of supplemental source IDs to baseline IDs")
    parser.add_argument("--baseline", type=Path, help="Original indexed commands folder or release ZIP")
    parser.add_argument("--rcvar", action="store_true", help="Also compare all XFC RCVar entries offline")
    parser.add_argument("--interfaces", type=Path, default=Path(__file__).resolve().parents[2]
                        / "examples/telecommand/closed-loop-interfaces.json")
    parser.add_argument("--csc", type=Path, default=Path(os.environ.get("SystemRoot", "C:/Windows"))
                        / "Microsoft.NET/Framework64/v4.0.30319/csc.exe")
    options = parser.parse_args()
    if (options.aliases or options.alias_map) and not (options.aliases and options.alias_map and options.baseline):
        parser.error("--aliases and --alias-map require each other and --baseline")
    if options.baseline and not options.library:
        parser.error("--baseline requires --library")
    with tempfile.TemporaryDirectory() as temp:
        compare(options, Path(temp))
