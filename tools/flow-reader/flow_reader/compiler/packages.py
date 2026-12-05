"""Read-only package overlay preparation and deterministic reuse."""
import hashlib
import os
from pathlib import Path
import shutil
import sys
import tempfile

from flow_reader.resources import READER_ROOT as HERE


def package_cache_root(*, resolve=True) -> Path:
    """The CLI's cache root; only already discovered dependencies are captured."""
    if override := os.environ.get("TYPST_PACKAGE_CACHE_PATH"):
        path = Path(override)
    else:
        if sys.platform == "darwin":
            base = Path.home() / "Library/Caches"
        elif sys.platform == "win32":
            base = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData/Local"))
        else:
            base = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache"))
        path = base / "typst/packages"
    return path.resolve() if resolve else path


def prepare_packages(original: Path, destination: Path) -> None:
    """Overlay package versions, with untouched packages linked read-only by convention.

    The destination must be new: never remove an arbitrary path or write through
    a link into an installed package. Typst only reads these source packages.
    """
    destination.mkdir()
    overlay = HERE / "packages"
    for source in (original, overlay):
        if not source.is_dir():
            raise ValueError(f"Package directory does not exist: {source}")
    versions: dict[Path, Path] = {}
    for source in (original, overlay):
        for manifest in source.glob("*/*/*/typst.toml"):
            versions[manifest.parent.relative_to(source)] = manifest.parent
    for relative, source in sorted(versions.items()):
        target = destination / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        if source.is_relative_to(overlay):
            shutil.copytree(source, target)
        else:
            target.symlink_to(source.resolve(), target_is_directory=True)


def _package_overlay_digest(original: Path, overlay: Path) -> str:
    for source in (original, overlay):
        if not source.is_dir():
            raise ValueError(f"Package directory does not exist: {source}")
    hasher = hashlib.sha256()
    hasher.update(str(original.resolve()).encode("utf-8"))
    hasher.update(b"\0")
    for manifest in sorted(original.glob("*/*/*/typst.toml")):
        rel = manifest.parent.relative_to(original).as_posix()
        stat = manifest.stat()
        hasher.update(f"orig:{rel}:{manifest.parent.resolve()}:{stat.st_mtime_ns}:{stat.st_size}\n".encode("utf-8"))
    for item in sorted(overlay.rglob("*")):
        if item.is_file():
            rel = item.relative_to(overlay).as_posix()
            with item.open("rb") as source:
                digest = hashlib.file_digest(source, "sha256").hexdigest()
            hasher.update(f"ovl:{rel}:{digest}\n".encode("utf-8"))
    return hasher.hexdigest()


def ensure_prepared_packages(original: Path, cache_parent: Path, *, preparer=prepare_packages) -> Path:
    """Return a stable, content-addressed prepared package directory under cache_parent.

    Keeping a stable path across compiles allows resident CompilerUniverse slots
    to retain package VFS and comemo memoization entries across incremental runs.
    """
    original = original.resolve()
    overlay = (HERE / "packages").resolve()
    digest = _package_overlay_digest(original, overlay)
    cache_parent.mkdir(parents=True, exist_ok=True)
    target = cache_parent / f".flow-packages-{digest[:16]}"
    marker = target / ".flow-packages-ready"
    if marker.is_file():
        try:
            if marker.read_text(encoding="utf-8").strip() == digest:
                return target
        except OSError:
            pass

    staging_parent = Path(tempfile.mkdtemp(prefix=".flow-packages-stage-", dir=cache_parent))
    try:
        staged = staging_parent / "packages"
        preparer(original, staged)
        (staged / ".flow-packages-ready").write_text(digest + "\n", encoding="utf-8")
        try:
            os.replace(staged, target)
        except OSError:
            if not marker.is_file():
                raise
    finally:
        shutil.rmtree(staging_parent, ignore_errors=True)

    # Best-effort cleanup of superseded overlay directories when more than 2 accumulate.
    try:
        siblings = sorted(
            (p for p in cache_parent.iterdir()
             if p.is_dir() and p.name.startswith(".flow-packages-") and p != target
             and not p.name.startswith(".flow-packages-stage-")),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        for stale in siblings[1:]:
            shutil.rmtree(stale, ignore_errors=True)
    except OSError:
        pass
    return target
