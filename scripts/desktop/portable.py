"""Build the Windows portable Desktop from a local DSH distribution and a verified VTSuite bundle."""
import argparse
import json
import shutil
import struct
import tarfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
VERSION = "0.2.1-rc.3"


def extract_desktop(archive, target):
    # Read the shipped Electron archive without changing it or repacking its native modules.
    # The shipped inspector includes long Markdown file names under nested packages.
    target = Path("\\\\?\\" + str(target.resolve()))
    with archive.open("rb") as stream:
        _, header_size, _, size = struct.unpack("<4I", stream.read(16))
        header = json.loads(stream.read(size))
        base = 8 + header_size

        def unpack(entry, path):
            if "files" in entry:
                path.mkdir()
                for name, child in entry["files"].items():
                    unpack(child, path / name)
            elif entry.get("unpacked"):
                shutil.copyfile(archive.with_suffix(".asar.unpacked") / path.relative_to(target), path)
            else:
                stream.seek(base + int(entry["offset"]))
                path.write_bytes(stream.read(entry["size"]))

        unpack(header, target)


def copy_host(source, output):
    output.mkdir(parents=True, exist_ok=False)
    for file in source.iterdir():
        if file.name == "DeepSeek Harness.exe":
            shutil.copyfile(file, output / "VTSuite.exe")
        elif file.name == "locales":
            shutil.copytree(file, output / file.name)
        elif file.suffix.lower() in {".pak", ".dll", ".dat", ".bin", ".txt", ".html", ".json"} or file.name == "version":
            shutil.copyfile(file, output / file.name)
    resources = output / "resources"
    resources.mkdir()
    for name in ("icon.png", "tray.ico"):
        shutil.copyfile(source / "resources" / name, resources / name)
    shutil.copytree(source / "resources/runtime", resources / "runtime",
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.log"))
    extract_desktop(source / "resources/app.asar", resources / "app")


def adapt_shell(output):
    app = output / "resources/app"
    manifest = json.loads((app / "package.json").read_bytes())
    if manifest["name"] != "@deepseek-ai/dsh-desktop" or manifest["version"] != VERSION:
        raise ValueError("Expected local DSH Desktop " + VERSION)
    shell = app / "lib/main.js"
    code = shell.read_text(encoding="utf-8")

    def replace(old, new):
        nonlocal code
        if code.count(old) != 1:
            raise ValueError("Unsupported DSH main.js at " + old[:60])
        code = code.replace(old, new)

    replace("app.setAppLogsPath();", 'import "./portable.mjs";\napp.setAppLogsPath();')
    replace('if (app.isPackaged || process.env.DSH_DESKTOP_DEV_APP === "1") app.setAsDefaultProtocolClient("dsh");',
            '// Portable Desktop does not own the installed dsh:// handler.')
    replace('if (process.platform !== "darwin") app.quit();', 'if (!quitting && process.platform !== "darwin") app.quit();')
    replace('if (quitting || shellInstallerOwnsQuit || sessionEnding) return;',
            'if (closingForQuit || quitting || shellInstallerOwnsQuit || sessionEnding) return;')
    replace('if (mainWindow === window) mainWindow = void 0;', '''if (mainWindow === window) mainWindow = void 0;
            if (closingForQuit) finishQuit();''')
    start = code.index('quitConfirmation.confirm().then((approved) => {')
    end = code.index('\n\t});\n\tmainWindow = createMainWindow();', start)
    code = code[:start] + 'requestQuit();' + code[end:]
    replace('const finishQuit = () => {', '''let closingForQuit = false;
    const requestQuit = createQuitHandler({
        dialog, current: () => mainWindow,
        stopped: () => quitting || shellInstallerOwnsQuit || closingForQuit,
        confirmTasks: async () => {
            const approved = await quitConfirmation.confirm();
            if (!approved && !enteredWorkspace && !recovery.active) await showWelcome();
            return approved;
        },
        close: window => {
            if (!window || window.isDestroyed()) return finishQuit();
            closingForQuit = true;
            window.webContents.once("will-prevent-unload", () => {
                closingForQuit = false;
                window.show();
                window.focus();
                dialog.showMessageBox(window, {type: "warning", message: "仍有未保存的内容，请处理后再退出。"});
            });
            window.close();
        }
    });
    const finishQuit = () => {''')
    shell.write_text('import { createQuitHandler } from "./quit.mjs";\n' + code, encoding="utf-8")
    for name in ("quit.mjs", "portable.mjs"):
        shutil.copyfile(HERE / name, shell.parent / name)


def add_bundle(archive, output):
    profile = output / "data/profiles/desktop"
    suite = profile / "node_modules/@vtsuite/all"
    suite.parent.mkdir(parents=True)
    with tarfile.open(archive) as tar:
        tar.extractall(suite.parent, filter="data")
    (suite.parent / "package").rename(suite)
    version = json.loads((suite / "package.json").read_bytes())["version"]
    profile.joinpath("package.json").write_text(json.dumps({
        "name": "dsh-profile-desktop", "private": True,
        "dependencies": {"@vtsuite/all": version},
        "dsh": {"profile": {"bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@vtsuite/all"]}}
    }, indent=2), encoding="utf-8")
    shutil.copyfile(HERE / "cordis.patch.yml", profile / "cordis.patch.yml")
    shutil.copyfile(HERE / "README.md", output / "使用说明.md")


def write_zip(output, archive):
    # Keep the root short so Windows Explorer can extract the Inspector dependency.
    root = Path("\\\\?\\" + str(output.resolve()))
    with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=5) as delivery:
        for file in root.rglob("*"):
            if file.is_file():
                delivery.write(file, "VT/" + file.relative_to(root).as_posix())


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("host", type=Path)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--zip", type=Path)
    args = parser.parse_args()
    copy_host(args.host, args.output)
    adapt_shell(args.output)
    add_bundle(args.bundle, args.output)
    if args.zip:
        write_zip(args.output, args.zip)
    print(args.output / "VTSuite.exe")
