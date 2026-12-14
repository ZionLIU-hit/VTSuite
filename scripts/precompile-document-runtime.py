"""Cache the spreadsheet bridge's standard-library bytecode in a staged Python ZIP."""
import sys
from pathlib import Path

# Run under the exact Python installed in the staged bundle. Discover the
# dependencies by importing the production entry point, without running it.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "native/vtsuite-runtime/tm/tools"))
from word_bridge import main, telemetry_xlsx  # noqa: F401
import locale  # argparse loads this when creating its parser
import zipfile


def bridge_sources(archive):
    sources = set()
    for module in tuple(sys.modules.values()):
        location = getattr(module, "__file__", None)
        if location and location.endswith(".py") and Path(location).is_relative_to(archive):
            sources.add(Path(location).relative_to(archive).as_posix())
    return sources


def build(output):
    archive = Path(sys.executable).parent / "python313.zip"
    if sys.version_info[:2] != (3, 13) or not archive.is_file():
        raise RuntimeError("Expected the staged private Python 3.13 interpreter")
    modules = bridge_sources(archive)
    # Compiler dependencies themselves are not part of the hot path.
    import py_compile
    import tempfile

    with tempfile.TemporaryDirectory() as directory, zipfile.ZipFile(archive) as src, zipfile.ZipFile(output, "x") as dst:
        source = Path(directory) / "source.py"
        compiled = Path(directory) / "source.pyc"
        names = set(src.namelist())
        for entry in src.infolist():
            name = entry.filename
            data = src.read(entry)
            dst.writestr(entry, data)
            if name not in modules or name + "c" in names:
                continue
            # Immutable release artifact. Keep .py fallback, deterministic
            # relative filenames and cache hashes independent of build time.
            source.write_bytes(data)
            py_compile.compile(source, compiled, dfile=name, doraise=True,
                               invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)
            dst.writestr(zipfile.ZipInfo(name + "c"), compiled.read_bytes())


if __name__ == "__main__":
    build(sys.argv[1])
