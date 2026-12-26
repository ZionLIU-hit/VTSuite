"""No DSH, live profile, network, pnpm store or external Python packages."""
from hashlib import sha256
import json
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch

update = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/offline-update.py"))


class OfflineUpdateTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.live = self.root / "profiles/live"
        self.backup = self.root / "recovery/live"
        self.live.mkdir(parents=True)
        self.files = {
            "package.json": b'{"dependencies":{"@vtsuite/all":"file:old.tgz"}}',
            "cordis.patch.yml": b"- id: vtsuite-testing\n  disabled: true\n- id: vtsuite-library\n  config:\n    catalogPath: 'D:/custom/catalog.json'\n",
            "pnpm-lock.yaml": b"original lock",
            "node_modules/@vtsuite/all/runtime/vtsuite-runtime.exe": b"old program",
            "model/catalog.json": b"untouched model",
        }
        for name, data in self.files.items():
            target = self.live / name
            target.parent.mkdir(exist_ok=True, parents=True)
            target.write_bytes(data)

    def assert_original(self):
        for name, data in self.files.items():
            self.assertEqual((self.live / name).read_bytes(), data)

    def test_interrupted_switch_restores_software_legacy_settings_and_lock_only(self):
        update["prepare"](self.live, self.backup)
        self.assertFalse((self.backup / "model").exists())
        self.assertFalse((self.live / "node_modules").exists())
        (self.live / "node_modules").mkdir()
        (self.live / "node_modules/partial").write_text("failed install")
        (self.live / "package.json").write_text("{}")
        (self.live / "cordis.patch.yml").write_text("failed migration")
        (self.live / "pnpm-lock.yaml").unlink()
        (self.live / "vtsuite-managed-catalog.json").write_text("bad override")
        update["restore"](self.live, self.backup)
        self.assert_original()
        self.assertFalse((self.live / "vtsuite-managed-catalog.json").exists())
        self.assertTrue((self.backup / "incomplete/partial").exists())

    def test_bad_package_missing_dependencies_and_wrong_version_cannot_pass_preflight(self):
        probe = self.root / "profiles/check"
        module = probe / "node_modules/@vtsuite/all"
        for name, rel in (("@vtsuite/all", "."), ("@vtsuite/workbench", update["WORKBENCH"])):
            (module / rel).mkdir(parents=True, exist_ok=True)
            (module / rel / "package.json").write_text(json.dumps(dict(name=name, version="1.0.0")))
        files = ("runtime/vtsuite-runtime.exe", "runtime/plugins/sqldrivers/qsqlite.dll",
                 "runtime/build-info.json", "runtime/tools/testing/document_renderer.py",
                 *(update["WORKBENCH"] + "/dist/" + n for n in
                   ["panel/VTSuite.Panel.exe", "index.js", "client.js", "reader-worker.cjs"]))
        manifest = self.root / "release.json"
        manifest.write_text(json.dumps(dict(name="@vtsuite/all", version="1.0.0",
                                           files={n: sha256(b"fixture").hexdigest() for n in files})))
        for name in files:
            file = module / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(b"fixture")
        update["verify"](probe, manifest)
        dependency = module / "runtime/plugins/sqldrivers/qsqlite.dll"
        dependency.unlink()
        with self.assertRaises(FileNotFoundError):
            update["verify"](probe, manifest)
        dependency.write_bytes(b"corrupted")
        with self.assertRaisesRegex(ValueError, "Incorrect package content"):
            update["verify"](probe, manifest)
        (module / "package.json").write_text('{"name":"@vtsuite/all","version":"0.5.0"}')
        with self.assertRaisesRegex(ValueError, "version"):
            update["verify"](probe, manifest)
        self.assert_original()

    def test_restore_can_retry_after_configuration_lock(self):
        for old in (True, False):
            for partial in (True, False):
                with self.subTest(old=old, partial=partial), tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    live, backup = root / "profile", root / "recovery"
                    live.mkdir()
                    (live / "package.json").write_bytes(b"{}")
                    config = live / "cordis.patch.yml"
                    config.write_bytes(b"old")
                    model = live / "model"
                    model.write_bytes(b"unchanged")
                    modules = live / "node_modules"
                    if old:
                        modules.mkdir()
                        (modules / "runtime").write_bytes(b"original")
                        (modules / "other-plugin").write_bytes(b"sibling")
                    update["prepare"](live, backup)
                    config.write_bytes(b"changed")
                    if partial:
                        modules.mkdir()
                        (modules / "partial").write_bytes(b"partial")
                    replace = Path.replace

                    def locked(source, target):
                        if target == config:
                            raise PermissionError("simulated configuration lock")
                        return replace(source, target)

                    with patch.object(Path, "replace", locked):
                        with self.assertRaises(PermissionError):
                            update["restore"](live, backup)
                    for _ in range(2):
                        update["restore"](live, backup)
                        self.assertEqual(config.read_bytes(), b"old")
                        self.assertEqual(modules.exists(), old)
                        self.assertEqual(model.read_bytes(), b"unchanged")
                        if old:
                            self.assertEqual((modules / "runtime").read_bytes(), b"original")
                            self.assertEqual((modules / "other-plugin").read_bytes(), b"sibling")
                        if partial:
                            self.assertEqual((backup / "incomplete/partial").read_bytes(), b"partial")

    def test_missing_backup_cannot_be_reported_as_success(self):
        update["prepare"](self.live, self.backup)
        (self.backup / "node_modules").rename(self.root / "lost")
        active = self.live / "node_modules"
        active.mkdir()
        (active / "new").write_bytes(b"new")
        with self.assertRaises(ValueError):
            update["restore"](self.live, self.backup)
        self.assertEqual((active / "new").read_bytes(), b"new")

    def test_recovery_point_is_bound_to_its_profile(self):
        update["prepare"](self.live, self.backup)
        other = self.root / "other"
        other.mkdir()
        with self.assertRaises(ValueError):
            update["restore"](other, self.backup)
        self.assertEqual(list(other.iterdir()), [])
        self.assertTrue((self.backup / "node_modules").is_dir())

    def test_failed_quarantine_or_rename_can_resume(self):
        for location in ("live", "backup"):
            with self.subTest(location=location), tempfile.TemporaryDirectory() as tmp:
                live, backup = Path(tmp) / "profile", Path(tmp) / "backup"
                original = live / "node_modules"
                original.mkdir(parents=True)
                (original / "runtime").write_bytes(b"old")
                (live / "package.json").write_bytes(b"{}")
                update["prepare"](live, backup)
                original.mkdir()
                (original / "partial").write_bytes(b"new")
                locked = original if location == "live" else backup / "node_modules"
                rename = Path.rename

                def interrupted(source, target):
                    if source == locked:
                        raise PermissionError("simulated directory lock")
                    return rename(source, target)

                with patch.object(Path, "rename", interrupted):
                    with self.assertRaises(PermissionError):
                        update["restore"](live, backup)
                update["restore"](live, backup)
                self.assertEqual((original / "runtime").read_bytes(), b"old")
                self.assertEqual((backup / "incomplete/partial").read_bytes(), b"new")

    def test_corrupt_settings_backup_is_refused(self):
        update["prepare"](self.live, self.backup)
        (self.backup / "package.json").write_bytes(b"changed")
        with self.assertRaises(ValueError):
            update["restore"](self.live, self.backup)
        self.assertEqual((self.live / "package.json").read_bytes(), self.files["package.json"])
        self.assertTrue((self.backup / "node_modules").is_dir())

    def test_consumed_backup_does_not_revert_later_edits(self):
        update["prepare"](self.live, self.backup)
        update["restore"](self.live, self.backup)
        target = self.live / "cordis.patch.yml"
        target.write_bytes(b"later edit")
        with self.assertRaises(ValueError):
            update["restore"](self.live, self.backup)
        self.assertEqual(target.read_bytes(), b"later edit")
        self.assertTrue((self.live / "node_modules").is_dir())


if __name__ == "__main__":
    unittest.main()
