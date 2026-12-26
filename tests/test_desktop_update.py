"""All Desktop update inputs are generated in a disposable, offline profile."""
import hashlib
import io
import json
from pathlib import Path
import runpy
import tarfile
import tempfile
import unittest
from unittest.mock import patch

desktop = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/install-scoped.py"))
switch = desktop["switch"]
write = desktop["write_atomic"]


def encoded(value):
    return json.dumps(value, ensure_ascii=False).encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


class DesktopUpdateTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.profile = self.root / "测试 Desktop"
        self.suite = self.profile / desktop["SUITE"]
        self.state = self.profile / ".vtsuite-updates"
        self.state.mkdir(parents=True)
        self.folder = self.root / "delivery"
        self.folder.mkdir()
        old = "file:old/vtsuite-all-0.6.2.tgz"
        self.package = {"dependencies": {"@vtsuite/all": old, "other": "1.0"},
                        "dsh": {"profile": {"bundles": ["@vtsuite/all", "other"]}}}
        lock = f"  '@vtsuite/all@{old}':\n    resolution: {{integrity: sha512-YWJj, tarball: {old}}}\n"
        self.put(self.profile, {
            "package.json": encoded(self.package),
            "pnpm-lock.yaml": lock.encode(),
            "node_modules/.pnpm/lock.yaml": lock.encode(),
            "node_modules/.modules.yaml": old.encode(),
            "node_modules/other/index.js": b"sibling",
            "cordis.patch.yml": b"- id: vtsuite-runtime-host\n  config: { tcEnabled: false }\n",
            "catalog.json": b"model", "sessions/one": b"session", "events/log": b"event",
        })
        files, self.old_ui = self.fixture("a", ["@vtsuite/sample-" + str(n) for n in range(12)])
        self.put(self.suite, files)
        self.original = self.inventory()
        self.release()

    def put(self, root, files):
        for name, data in files.items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)

    def inventory(self):
        return {p.relative_to(self.profile).as_posix(): p.read_bytes()
                for p in self.profile.rglob("*") if p.is_file() and not p.is_relative_to(self.state)}

    def fixture(self, key, packages):
        files = {"package.json": encoded({"name": "@vtsuite/all", "version": "0.6.2",
                                          "bundledDependencies": packages}),
                 desktop["BUILD"]: encoded({"sourceRevision": key*40, "sourceDirty": False,
                                            "runtimeVersion": "0.6.2", "configuration": "Release"}),
                 "runtime/vtsuite-runtime.exe": key.encode(),
                 "runtime/plugins/sqldrivers/qsqlite.dll": b"driver",
                 "runtime/tools/testing/document_renderer.py": b"renderer"}
        for package in packages:
            base = f"node_modules/{package}/"
            files[base + "package.json"] = encoded({"name": package, "version": "0.6.2"})
            for filename in ("panel/VTSuite.Panel.exe", "client.js", "index.js", "reader-worker.cjs"):
                files[base + "dist/" + filename] = key.encode()
        ui = {"sourceRevision": key*40, "desktopUiRevision": key*7 + "-desktop",
              "files": {n: sha(v) for n, v in files.items()}}
        files[desktop["UI"]] = encoded(ui)
        return files, ui

    def release(self, extra=None):
        files, ui = self.fixture("b", ["@vtsuite/workbench"])
        bundle = self.folder / "vtsuite-all-0.6.2.tgz"
        with tarfile.open(bundle, "w:gz") as tar:
            for name, data in (files | (extra or {})).items():
                entry = tarfile.TarInfo("package/" + name)
                entry.size = len(data)
                tar.addfile(entry, io.BytesIO(data))
        digest = sha(bundle.read_bytes())
        self.put(self.folder, {
            "desktop-ui-update.json": encoded({"version": "0.6.2", "ui": ui,
                                               "previousTesting": [self.old_ui], "bundleSha256": digest}),
            "vtsuite-bundle.json": encoded({"name": "@vtsuite/all", "version": "0.6.2", "sha256": digest,
                                            "files": {n: sha(v) for n, v in files.items()}})
        })

    def update(self, rollback=False):
        switch(self.profile, self.folder, self.state, rollback)

    def test_consolidates_same_version_and_retries_without_changing_other_plugins(self):
        self.update()
        new = self.inventory()
        for name, data in self.original.items():
            if name not in desktop["RECORDS"] and not name.startswith(desktop["SUITE"] + "/"):
                self.assertEqual(new[name], data)
        self.assertEqual([p.name for p in (self.suite / "node_modules/@vtsuite").iterdir()], ["workbench"])
        spec = json.loads(new["package.json"])["dependencies"]["@vtsuite/all"]
        self.assertEqual((self.profile / spec[5:]).read_bytes(), (self.folder / "vtsuite-all-0.6.2.tgz").read_bytes())
        self.assertNotIn(b"sha512-YWJj", new["pnpm-lock.yaml"])
        for name in desktop["RECORDS"]:
            self.assertIn(spec.encode(), new[name])
        self.update()
        self.assertEqual(new, self.inventory())
        for _ in range(2):
            self.update(rollback=True)
            self.assertEqual(self.original, self.inventory())

    def test_lock_during_restore_can_resume_but_later_settings_are_not_overwritten(self):
        self.update()
        replace = Path.replace

        def fail(source, target):
            if target == self.profile / "pnpm-lock.yaml":
                raise PermissionError("synthetic lock")
            return replace(source, target)

        with patch.object(Path, "replace", fail), self.assertRaises(PermissionError):
            self.update(rollback=True)
        self.assertTrue((self.state / "pending").exists())
        self.update(rollback=True)
        self.assertEqual(self.original, self.inventory())
        (self.profile / "package.json").write_bytes(b"later edit")
        with self.assertRaises(ValueError):
            self.update(rollback=True)
        self.assertEqual((self.profile / "package.json").read_bytes(), b"later edit")
        self.assertFalse((self.state / "pending").exists())

    def test_failed_replacement_rolls_back(self):
        def interrupted(target, data):
            if target == self.profile / "pnpm-lock.yaml":
                raise PermissionError("synthetic lock")
            write(target, data)
        with patch.dict(switch.__globals__, {"write_atomic": interrupted}), self.assertRaises(PermissionError):
            self.update()
        self.assertEqual(self.original, self.inventory())

    def test_bad_metadata_and_traversal_do_not_modify_the_profile(self):
        manifest = self.folder / "desktop-ui-update.json"
        damaged = json.loads(manifest.read_bytes())
        damaged["ui"]["desktopUiRevision"] = "wrong"
        manifest.write_bytes(encoded(damaged))
        with self.assertRaises(ValueError):
            self.update()
        self.release({"../escape": b"rejected"})
        with self.assertRaises(ValueError):
            self.update()
        self.assertEqual(self.original, self.inventory())

    def test_unrecognized_package_layout_is_rejected(self):
        self.package["dependencies"]["@vtsuite/all"] = "link:../dev"
        (self.profile / "package.json").write_bytes(encoded(self.package))
        untouched = self.inventory()
        with self.assertRaises(ValueError):
            self.update()
        self.assertEqual(untouched, self.inventory())


if __name__ == "__main__":
    unittest.main()
