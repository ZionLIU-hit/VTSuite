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
DESKTOP_SUITE = "node_modules/@vtsuite/all"
DESKTOP_RECORDS = ("package.json", "pnpm-lock.yaml", "node_modules/.pnpm/lock.yaml",
                   "node_modules/.modules.yaml")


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


def prepare(profile: Path, backup: Path, *, desktop=False) -> None:
    # Copy all small files before touching installed software. Move the tree
    # on the same volume to preserve pnpm links, including absolute junctions.
    if not (profile / "package.json").is_file():
        raise ValueError("The installed profile has no package manifest")
    backup.mkdir(parents=True, exist_ok=False)
    records = DESKTOP_RECORDS if desktop else SETTINGS
    for name in records:
        source = profile / name
        if source.is_symlink() or (desktop and source.resolve() != source.absolute()):
            raise ValueError(f"Cannot update linked profile setting: {name}")
        if source.exists():
            (backup / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, backup / name)
    modules = profile / (DESKTOP_SUITE if desktop else "node_modules")
    checkpoint = {"profile": str(profile.resolve()), "modules": directory_id(modules),
                  "desktop": desktop, "settings": settings_hashes(backup, records)}
    # Persist intent before the rename. A retry must distinguish an already
    # restored tree from a failed install, even after a process restart.
    marker = backup / "recovery.tmp"
    marker.write_text(json.dumps(checkpoint), encoding="utf-8")
    marker.replace(backup / "recovery.json")
    if checkpoint["modules"] is not None:
        modules.rename(backup / ("suite" if desktop else "node_modules"))


def directory_id(path: Path):
    if path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction()):
        raise ValueError("Unexpected link in recovery path")
    try:
        info = path.stat()
    except FileNotFoundError:
        return None
    if not path.is_dir() or not info.st_ino:
        raise ValueError("Cannot identify local software directory")
    return [info.st_dev, info.st_ino]


def settings_hashes(root: Path, records=SETTINGS):
    result = {}
    for name in records:
        path = root / name
        if path.is_symlink() or (records == DESKTOP_RECORDS and path.resolve() != path.absolute()):
            raise ValueError(f"Cannot recover linked setting: {name}")
        if path.exists():
            result[name] = hashlib.sha256(path.read_bytes()).hexdigest()
    return result


def restore(profile: Path, backup: Path, *, desktop=False) -> None:
    marker = backup / "recovery.json"
    if not marker.is_file():
        raise ValueError("Missing recovery metadata. Preserve this backup for manual recovery.")
    state = read_json(marker)
    records = DESKTOP_RECORDS if desktop else SETTINGS
    if (state.get("desktop", False) != desktop or state["profile"] != str(profile.resolve())
            or "package.json" not in state["settings"]
            or settings_hashes(backup, records) != state["settings"]):
        raise ValueError("Wrong profile or incomplete recovery point")
    modules = profile / (DESKTOP_SUITE if desktop else "node_modules")
    saved = backup / ("suite" if desktop else "node_modules")
    if desktop and (modules.resolve() != modules or saved.resolve() != saved):
        raise ValueError("Cannot recover linked desktop package")
    old = state["modules"]
    active, stored = directory_id(modules), directory_id(saved)
    done = backup / "restored"
    current = settings_hashes(profile, records)
    if done.exists():
        if active != old or current != state["settings"]:
            raise ValueError("Profile changed after recovery")
        return
    if stored is not None and stored != old:
        raise ValueError("Unexpected backup directory")
    if old is not None and stored is None and active != old:
        raise ValueError("Original software directory missing")
    if active is not None and active != old:
        quarantine = backup / "incomplete"
        if quarantine.exists():
            raise ValueError("Unexpected second incomplete installation")
        modules.rename(quarantine)
    if stored is not None:
        saved.rename(modules)
    for name in records:
        source, target = backup / name, profile / name
        if name in state["settings"]:
            tmp = backup / (name + ".restore")
            shutil.copy2(source, tmp)
            tmp.replace(target)
        elif target.exists():
            target.rename(backup / (name + ".incomplete"))
    if directory_id(modules) != old or settings_hashes(profile, records) != state["settings"]:
        raise ValueError("Recovery verification failed")
    done.touch(exist_ok=False)


if __name__ == "__main__":
    action, root, argument = sys.argv[1:]
    {"verify": verify, "prepare": prepare, "restore": restore}[action](Path(root), Path(argument))
