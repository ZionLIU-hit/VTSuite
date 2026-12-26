"""No DSH, live profile, network, pnpm store or external Python packages."""
from hashlib import sha256
import json
from pathlib import Path
import runpy
import tempfile
import unittest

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


if __name__ == "__main__":
    unittest.main()
