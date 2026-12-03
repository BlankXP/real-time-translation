"""Create the installable extension from the current runtime files."""

import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parent.parent
RUNTIME_DIRS = ("background", "content", "icons", "offscreen", "options", "popup", "shared")
RUNTIME_SUFFIXES = {".js", ".css", ".html", ".png"}


def package_extension():
    manifest_path = ROOT / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    files = [manifest_path]
    for directory in RUNTIME_DIRS:
        files.extend(path for path in (ROOT / directory).rglob("*")
                     if path.is_file() and path.suffix in RUNTIME_SUFFIXES)
    output = ROOT / "dist" / f"bpflow-extension-v{manifest['version']}.zip"
    output.parent.mkdir(exist_ok=True)
    temporary = output.with_suffix(".tmp")
    try:
        with ZipFile(temporary, "w") as archive:
            for path in sorted(files):
                entry = ZipInfo(path.relative_to(ROOT).as_posix())
                archive.writestr(entry, path.read_bytes(), compress_type=ZIP_DEFLATED)
        temporary.replace(output)
    finally:
        temporary.unlink(missing_ok=True)
    print(output)


if __name__ == "__main__":
    package_extension()
