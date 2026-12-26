"""Run with the validated staging Profile's private Python, never the live one."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import shutil
import sys

# Only files managed by the package manager or this installer belong here.
# Never copy or restore an entire DSH profile (catalogs, history, sessions).
SETTINGS = ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "cordis.patch.yml",
            "vtsuite-managed-catalog.json", "vtsuite-dsh-command.txt")
WORKBENCH = "node_modules/@vtsuite/workbench"


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def verify(profile: Path, manifest: Path) -> None:
    release = read_json(manifest)
    bundle = profile / "node_modules/@vtsuite/all"
    for package, module in (("@vtsuite/all", bundle), ("@vtsuite/workbench", bundle / WORKBENCH)):
        installed = read_json(module / "package.json")
        if installed["name"] != package or installed["version"] != release["version"]:
            raise ValueError(f"Unexpected installed package or version: {package}")
    required = {"runtime/vtsuite-runtime.exe", "runtime/plugins/sqldrivers/qsqlite.dll",
                "runtime/build-info.json", "runtime/tools/testing/document_renderer.py",
                WORKBENCH + "/dist/panel/VTSuite.Panel.exe", WORKBENCH + "/dist/index.js",
                WORKBENCH + "/dist/client.js", WORKBENCH + "/dist/reader-worker.cjs"}
    if release["name"] != "@vtsuite/all" or not required.issubset(release["files"]):
        raise ValueError("Incomplete release manifest")
    for relative, expected in release["files"].items():
        if Path(relative).anchor or ".." in Path(relative).parts:
            raise ValueError("Invalid release file path")
        with (bundle / relative).open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                raise ValueError(f"Incorrect package content: {relative}")


def prepare(profile: Path, backup: Path) -> None:
    # Copy all small files before touching installed software. Move the tree
    # on the same volume to preserve pnpm links, including absolute junctions.
    if not (profile / "package.json").is_file():
        raise ValueError("The installed profile has no package manifest")
    backup.mkdir(parents=True, exist_ok=False)
    for name in SETTINGS:
        source = profile / name
        if source.is_symlink():
            raise ValueError(f"Cannot update linked profile setting: {name}")
        if source.exists():
            shutil.copy2(source, backup / name)
    modules = profile / "node_modules"
    if modules.is_symlink() or (hasattr(modules, "is_junction") and modules.is_junction()):
        raise ValueError("Profile node_modules must be a local directory.")
    if modules.exists():
        modules.rename(backup / "node_modules")


def restore(profile: Path, backup: Path) -> None:
    # Quarantine an incomplete install rather than recursively deleting it.
    if not (backup / "package.json").is_file():
        raise ValueError("Incomplete recovery point")
    modules = profile / "node_modules"
    if modules.exists():
        modules.rename(backup / "incomplete")
    if (backup / "node_modules").exists():
        (backup / "node_modules").rename(modules)
    for name in SETTINGS:
        source, target = backup / name, profile / name
        if source.exists():
            tmp = backup / (name + ".restore")
            shutil.copy2(source, tmp)
            tmp.replace(target)
        elif target.exists():
            target.rename(backup / (name + ".incomplete"))


if __name__ == "__main__":
    action, root, argument = sys.argv[1:]
    {"verify": verify, "prepare": prepare, "restore": restore}[action](Path(root), Path(argument))
