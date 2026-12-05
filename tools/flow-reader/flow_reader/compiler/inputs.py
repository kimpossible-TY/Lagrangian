"""Bounded filesystem signatures for accepted compiler inputs."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat

MAX_SOURCE_BYTES = 2 * 1024 * 1024


def read_bounded_input(path, remaining):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size > remaining:
            raise ValueError("Unsupported or oversized compiler input")
        raw = stream.read(before.st_size + 1)
        after = os.fstat(stream.fileno())
        if len(raw) != before.st_size or executable_identity(before) != executable_identity(after):
            raise ValueError("Compiler input changed during read")
        return raw


def _input_paths(project, dependencies, max_files=None):
    paths = {project.root / project.entry}
    if max_files is not None and max_files < len(paths):
        raise ValueError("Too many accepted compiler inputs")
    for dependency in dependencies:
        paths.add(Path(dependency))
        if max_files is not None and len(paths) > max_files:
            raise ValueError("Too many accepted compiler inputs")
    return paths


def bounded_inputs(project, dependencies, limits):
    max_files, remaining = limits
    for path in sorted(_input_paths(project, dependencies, max_files)):
        canonical = path.resolve(strict=True)
        raw = read_bounded_input(canonical, remaining)
        remaining -= len(raw)
        yield path, canonical, raw


def input_fingerprint(project, dependencies, *, overrides=None, limits=None):
    """Content changes count as edits; compiler binaries and mtimes do not."""
    result = hashlib.sha256()
    if limits is not None:
        for path, _, raw in bounded_inputs(project, dependencies, limits):
            result.update(str(path).encode())
            result.update(raw)
        return result.hexdigest()
    resolved_overrides = (
        {Path(path).resolve(): content for path, content in overrides.items()}
        if overrides
        else None
    )
    for path in sorted(_input_paths(project, dependencies)):
        if resolved_overrides is not None:
            resolved = path.resolve()
            if resolved in resolved_overrides:
                result.update(str(path).encode())
                result.update(resolved_overrides[resolved])
                continue
        if not path.is_file():
            continue
        result.update(str(path).encode())
        with path.open("rb") as source:
            while chunk := source.read(65536):
                result.update(chunk)
    return result.hexdigest()


def declared_source_paths(project, dependencies):
    """Resolve workspace Typst inputs, retaining missing declared identities."""
    root, packages = project.root.resolve(), project.packages.resolve()
    names = {Path(name) for name in dependencies} | {root / project.entry}
    for path in sorted({name.resolve() for name in names}):
        if (path.suffix == ".typ" and path.is_relative_to(root)
                and not path.is_relative_to(packages)):
            yield path


def source_paths(project, dependencies):
    """Inspect only bounded, accepted Typst dependencies inside the workspace."""
    for path in declared_source_paths(project, dependencies):
        if path.is_file() and path.stat().st_size <= MAX_SOURCE_BYTES:
            yield path


def shadow_sources(root, destination, sources):
    """Copy overlay files first, then link untouched workspace inputs."""
    destination.mkdir()
    for name, content in sources.items():
        if name.is_absolute() or ".." in name.parts:
            raise ValueError(f"Invalid shadow path: {name}")
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content.encode("utf-8") if isinstance(content, str) else content)

    def link_untouched(original, target):
        for child in original.iterdir():
            new = target / child.name
            if new.is_dir():
                link_untouched(child, new)
            elif not new.exists():
                new.symlink_to(child, target_is_directory=child.is_dir())

    link_untouched(root, destination)


def compiler_fonts(root, fonts, *, max_paths=None):
    """Resolve Typst's explicit font paths, or its inherited paths when absent."""
    inherited = os.environ.get("TYPST_FONT_PATHS", "")
    paths = fonts or tuple(Path(path) for path in inherited.split(os.pathsep) if path)
    if max_paths is not None and len(paths) > max_paths:
        raise ValueError("Too many compiler font roots")
    return tuple((root / font).resolve() for font in paths)


def executable_identity(stat):
    return (stat.st_dev, stat.st_ino, stat.st_ctime_ns, stat.st_mtime_ns, stat.st_size)


def source_signature(project, dependencies=(), *, max_entries=None):
    """Stat compiler inputs; never recursively enumerate the user's project."""
    result = []
    paths = _input_paths(project, dependencies, max_entries)
    remaining = max_entries

    def charge():
        nonlocal remaining
        if remaining is not None:
            if remaining <= 0:
                raise ValueError("Compiler metadata scan exceeds the entry limit")
            remaining -= 1

    def directory_entries(path):
        with os.scandir(path) as entries:
            for entry in entries:
                charge()
                yield entry

    executables = set()
    for executable in (
        project.compiler,
        getattr(project, "engine", None) or os.environ.get("FLOW_TEST_ENGINE") or os.environ.get("FLOW_ENGINE_PATH"),
    ):
        if executable and (resolved := shutil.which(str(Path(executable).expanduser()))):
            executables.add(Path(resolved).resolve())
    paths.update(executables)
    # Fonts are not included in Typst's dependency JSON. Enumerate only the
    # explicitly configured font roots, pruning ignored folders before descent.
    for root in compiler_fonts(project.root, project.fonts, max_paths=max_entries):
        paths.add(root)
        folders = [root] if root.is_dir() else []
        while folders:
            charge()
            folder = folders.pop()
            try:
                for entry in directory_entries(folder):
                    if entry.is_dir():
                        if not entry.name.startswith(".") and not entry.is_symlink():
                            folders.append(Path(entry.path))
                    elif Path(entry.name).suffix.lower() in {".ttf", ".otf", ".ttc", ".otc"}:
                        paths.add(Path(entry.path))
            except OSError:
                if max_entries is not None:
                    raise
    # Directory entry names detect newly created imports. Metadata-only changes
    # (for example a File Provider timestamp update) are not new compiler input.
    # Enumerate only known parents, without opening their children's contents.
    paths.update(path.parent for path in list(paths))
    for path in paths:
        charge()
        try:
            info = path.stat()
            if path in executables:
                result.append((str(path), "executable", executable_identity(info)))
            elif stat.S_ISDIR(info.st_mode):
                names = sorted(entry.name for entry in directory_entries(path) if entry.name != ".DS_Store")
                digest = hashlib.sha256(json.dumps(names).encode()).hexdigest()
                result.append((str(path), "directory", digest))
            else:
                result.append((str(path), info.st_mtime_ns, info.st_size))
        except FileNotFoundError:
            result.append((str(path), None, None))
    return tuple(sorted(result))


def artifact_signature(project, dependencies=(), *, overrides=None):
    """Bind a compiled HTML artifact to source bytes plus compiler, font and directory inputs."""
    resolved_overrides = (
        {Path(path).resolve() for path in overrides}
        if overrides
        else set()
    )
    signature = source_signature(project, dependencies)
    if resolved_overrides:
        filtered = tuple(
            entry for entry in signature
            if entry[1] == "directory" or Path(entry[0]).resolve() not in resolved_overrides
        )
    else:
        filtered = signature
    return (
        input_fingerprint(project, dependencies, overrides=overrides),
        filtered,
    )
