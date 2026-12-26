"""Offline, scoped update of an existing DSH Desktop VTSuite file installation.

Run with the delivery's private Python. No package manager, live Python, network,
DSH credentials, catalog files or sibling plugins are needed.
"""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import tarfile
import tempfile
import uuid

HERE = Path(__file__).resolve().parent
helper = runpy.run_path(str(HERE / "offline-update.py"))
SUITE = helper["DESKTOP_SUITE"]
RECORDS = helper["DESKTOP_RECORDS"]
read_json = helper["read_json"]
UI = "desktop-ui-build.json"
BUILD = "runtime/build-info.json"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(path, algorithm="sha256"):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, algorithm)


def write_atomic(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        out.write(data)
    Path(out.name).replace(path)


def safe(root, name):
    p = root / name
    require(p.resolve() == p and p.is_relative_to(root) and ".." not in p.parts
            and not p.is_symlink(), f"Unexpected linked or unsafe path: {p}")
    return p


def extended(path):
    # Embedded Python can be started from systems without Win32 long paths.
    text = str(path)
    if os.name != "nt" or text.startswith("\\\\?\\"):
        return path
    return Path("\\\\?\\UNC\\" + text[2:] if text.startswith("\\\\") else "\\\\?\\" + text)


def check_identity(suite, expected=None):
    info = read_json(safe(suite, BUILD))
    package = read_json(safe(suite, "package.json"))
    require(package["name"] == "@vtsuite/all" and info["runtimeVersion"] == package["version"]
            and info["configuration"] == "Release" and info["sourceDirty"] is False
            and re.fullmatch("[0-9a-f]{40}", info["sourceRevision"]), "Unrecognized or dirty installation.")
    marker = safe(suite, UI)
    if not marker.is_file():
        # Pre-desktop-manifest testing bundles also have a native build identity.
        require(expected is None and package.get("bundledDependencies") == ["@vtsuite/workbench"]
                and safe(suite, "node_modules/@vtsuite/workbench/dist/client.js").is_file(),
                "Missing installed desktop UI identity.")
        return None
    ui = read_json(marker)
    require(ui["sourceRevision"] == info["sourceRevision"] and ui["desktopUiRevision"]
            and ui["files"] and (expected is None or ui == expected), "Desktop UI identity mismatch.")
    for name, sha in ui["files"].items():
        require(digest(safe(suite, name)).hexdigest() == sha, f"Installed file differs: {name}")
    return ui


def unpack(folder, incoming):
    release = read_json(folder / "desktop-ui-update.json")
    manifest = read_json(folder / "vtsuite-bundle.json")
    version = release["version"]
    require(re.fullmatch(r"\d+\.\d+\.\d+([+-][a-zA-Z0-9.-]+)?", version)
            and manifest["version"] == version, "Invalid release version.")
    bundle = safe(folder, f"vtsuite-all-{version}.tgz")
    require(digest(bundle).hexdigest() == release["bundleSha256"] == manifest["sha256"],
            "Desktop archive checksum mismatch.")
    suite = incoming / SUITE
    suite.mkdir(parents=True)
    with tarfile.open(bundle, "r:gz") as tar:
        for item in tar:
            require(item.name.startswith("package/") and (item.isfile() or item.isdir())
                    and "\\" not in item.name and ":" not in item.name,
                    f"Unexpected archive entry: {item.name}")
            if item.isdir():
                continue
            dest = safe(suite, item.name[len("package/"):])
            dest.parent.mkdir(parents=True, exist_ok=True)
            with tar.extractfile(item) as src, dest.open("xb") as out:
                shutil.copyfileobj(src, out)
    helper["verify"](incoming, folder / "vtsuite-bundle.json")
    require(read_json(suite / UI) == release["ui"]
            and read_json(suite / BUILD)["sourceRevision"] == release["ui"]["sourceRevision"]
            and read_json(suite / "package.json")["bundledDependencies"] == ["@vtsuite/workbench"]
            and set(manifest["files"]) == set(release["ui"]["files"]) | {UI}
            and all(manifest["files"][p] == h for p, h in release["ui"]["files"].items()),
            "UI, runtime and release manifest disagree.")
    return release, bundle


def package_records(profile, target):
    """Only rewrite the existing local tarball reference and its pnpm integrity."""
    old = read_json(safe(profile, "package.json"))["dependencies"]["@vtsuite/all"]
    require(re.fullmatch(r"file:[^\r\n]+\.tgz", old), "Expected an existing local TGZ installation.")
    new = "file:" + target.relative_to(profile).as_posix()
    before, after = old.encode(), new.encode()
    integrity = b"sha512-" + base64.b64encode(digest(target, "sha512").digest())
    updated = {}
    for name in RECORDS:
        path = safe(profile, name)
        if not path.exists():
            continue
        data = path.read_bytes()
        if name == "package.json":
            key = json.dumps(old, ensure_ascii=False).encode()
            require(data.count(key) == 1, "Ambiguous @vtsuite/all dependency.")
            data = data.replace(key, json.dumps(new).encode())
        else:
            require(before in data, f"Unsupported or stale VTSuite references in {name}.")
            if name.endswith("lock.yaml"):
                pattern = rb"(integrity:\s*)sha512-[A-Za-z0-9+/=]+(?=,\s*tarball:\s*['\"]?" + re.escape(before) + rb"['\"]?\s*[,}])"
                data, count = re.subn(pattern, lambda m: m[1] + integrity, data)
                require(count == 1, f"Ambiguous VTSuite tarball integrity in {name}.")
            data = data.replace(before, after)
        updated[name] = data
    return updated


def restore(profile, transaction, pending=None):
    backup = transaction / "backup"
    state = read_json(backup / "recovery.json")
    changes = read_json(transaction / "changes.json")
    # A manual rollback must not overwrite a later upgrade or pnpm changes.
    for name in RECORDS:
        path = safe(profile, name)
        current = digest(path).hexdigest() if path.exists() else None
        require(current in (state["settings"].get(name), changes["settings"].get(name)),
                f"Profile changed since update: {name}")
    current = helper["directory_id"](safe(profile, SUITE))
    require(current in (None, state["modules"], changes["modules"]), "Another installation is active.")
    if pending is not None:
        write_atomic(pending, transaction.name.encode())
    helper["restore"](profile, backup, desktop=True)


def switch(profile, folder, state, rollback=False):
    pending = safe(state, "pending")
    previous = safe(state, "last")

    def transaction(marker):
        key = marker.read_text(encoding="ascii")
        require(re.fullmatch("[0-9a-f]{32}", key), "Invalid recovery point.")
        return safe(state, key)

    if pending.exists():
        interrupted = transaction(pending)
        # prepare() writes recovery.json before the first rename.
        if (interrupted / "backup/recovery.json").exists():
            restore(profile, interrupted)
        pending.unlink()
        print("Previous interrupted operation recovered.")
        if rollback:
            return
    if rollback:
        require(previous.is_file(), "No Desktop recovery point.")
        restore(profile, transaction(previous), pending)
        pending.unlink()
        print("Restored previous Desktop installation.")
        return

    installed = safe(profile, SUITE)
    require(installed.is_dir(), "VTSuite is not installed as a physical folder in this profile.")
    old_ui = check_identity(installed)
    with tempfile.TemporaryDirectory(dir=state, prefix="stage-") as staging:
        incoming = Path(staging)
        release, bundle = unpack(folder, incoming)
        ui = release["ui"]
        check_identity(incoming / SUITE, ui)
        if old_ui == ui:
            helper["verify"](profile, folder / "vtsuite-bundle.json")
            print("Already installed:", ui["desktopUiRevision"])
            return
        if old_ui:
            known = [x for x in release["previousTesting"] if x["sourceRevision"] == old_ui["sourceRevision"]]
            require(not known or old_ui in known, "Installed UI differs from its recorded revision.")
        key = uuid.uuid4().hex
        checkpoint = state / key
        checkpoint.mkdir()
        target = checkpoint / bundle.name
        shutil.copyfile(bundle, target)
        require(digest(target).hexdigest() == release["bundleSha256"], "Cached archive changed.")
        updates = package_records(profile, target)
        changes = {"settings": {n: hashlib.sha256(data).hexdigest() for n, data in updates.items()},
                   "modules": helper["directory_id"](incoming / SUITE)}
        write_atomic(checkpoint / "changes.json", json.dumps(changes).encode())
        write_atomic(pending, key.encode())
        backup = checkpoint / "backup"
        try:
            helper["prepare"](profile, backup, desktop=True)
            (incoming / SUITE).rename(installed)
            for name, data in updates.items():
                write_atomic(profile / name, data)
            helper["verify"](profile, folder / "vtsuite-bundle.json")
            check_identity(installed, ui)
            require(helper["settings_hashes"](profile, RECORDS) == changes["settings"],
                    "Package record verification failed.")
            write_atomic(previous, key.encode())
        except BaseException:
            if (backup / "recovery.json").exists():
                restore(profile, checkpoint)
            pending.unlink()
            raise
        pending.unlink()
        print("Installed:", ui["desktopUiRevision"], "Recovery point:", checkpoint)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("profile", nargs="?", type=Path, help="explicit isolated test profile")
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument("--rollback", action="store_true")
    actions.add_argument("--check-package", action="store_true")
    args = parser.parse_args()
    if args.check_package:
        with tempfile.TemporaryDirectory(dir=extended(Path(tempfile.gettempdir()).resolve())) as tmp:
            release, _ = unpack(HERE, Path(tmp).resolve())
            print("Verified Desktop package:", release["ui"]["desktopUiRevision"])
        return
    home = Path(os.environ.get("DSH_HOME") or Path.home() / ".dsh")
    desktop = (home / "profiles/desktop").resolve()
    profile = (args.profile or desktop).resolve()
    require(profile.is_dir(), "Desktop profile not found. This updater requires an existing Desktop install.")
    if profile == desktop and os.name == "nt":
        probe = ("$p = Get-Process -Name 'DeepSeek Harness','vtsuite-runtime','VTSuite.Panel' -ErrorAction SilentlyContinue; "
                 "if ($p | Where-Object { $_.Threads.Count -gt 0 -or $_.HandleCount -gt 0 }) { exit 1 }; exit 0")
        require(subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", probe]).returncode == 0,
                "Close DSH Desktop, VTSuite panels and runtime before updating.")
    profile = extended(profile)
    state = safe(profile, ".vtsuite-updates")
    state.mkdir(exist_ok=True)
    with safe(state, "update.lock").open("a+b") as lock:
        if os.name == "nt":
            import msvcrt
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        switch(profile, HERE, state, args.rollback)


if __name__ == "__main__":
    main()
