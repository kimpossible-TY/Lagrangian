"""Bounded filesystem signatures for accepted compiler inputs."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat

MAX_SOURCE_BYTES = 2 * 1024 * 1024
HTML_INPUT_LIMITS = (1024, 32 * 1024 * 1024)
MAX_EVIDENCE_PATH = 4096
FONT_SUFFIXES = {".ttf", ".otf", ".ttc", ".otc"}


class MetadataBudget:
    def __init__(self, entries):
        self.remaining = entries

    def probe(self, operation, *args, **kwargs):
        if self.remaining <= 0:
            raise ValueError("Compiler metadata scan exceeds the entry limit")
        self.remaining -= 1
        return operation(*args, **kwargs)


def read_bounded_input(path, remaining, probe):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    descriptor = probe(os.open, path, flags)
    try:
        before = probe(os.fstat, descriptor)
        if not stat.S_ISREG(before.st_mode) or before.st_size > remaining:
            raise ValueError("Unsupported or oversized compiler input")
        with os.fdopen(descriptor, "rb", closefd=False) as stream:
            raw = stream.read(before.st_size)
        after = probe(os.fstat, descriptor)
        if len(raw) != before.st_size or executable_identity(before) != executable_identity(after):
            raise ValueError("Compiler input changed during read")
        return raw
    finally:
        os.close(descriptor)


def _input_paths(project, dependencies, max_files=None):
    paths = {project.root / project.entry}
    if max_files is not None and max_files < len(paths):
        raise ValueError("Too many accepted compiler inputs")
    for dependency in dependencies:
        paths.add(Path(dependency))
        if max_files is not None and len(paths) > max_files:
            raise ValueError("Too many accepted compiler inputs")
    return paths


def paged_input_records(project, dependencies, source_stamp, budget, *, limits=HTML_INPUT_LIMITS):
    """Check known metadata and read source and configured font bytes once."""
    max_files, remaining = limits
    paths = _input_paths(project, dependencies, max_files)
    fonts = set()
    if source_signature(project, dependencies, budget=budget, font_files=fonts) != source_stamp:
        raise ValueError("Compiler metadata changed since publication")
    if len(paths) + len(fonts) > max_files:
        raise ValueError("Too many accepted compiler inputs")
    records = {"files": {}, "fonts": {}}
    for kind, names in (("files", paths), ("fonts", fonts)):
        for name in sorted(names):
            if len(os.fsencode(name)) > MAX_EVIDENCE_PATH:
                raise ValueError("Compiler input path exceeds the evidence limit")
            resolved = budget.probe(name.resolve, strict=True)
            key = str(resolved if kind == "files" else name)
            if key in records[kind]:
                continue
            raw = read_bounded_input(resolved, remaining, budget.probe)
            remaining -= len(raw)
            records[kind][key] = (raw, hashlib.sha256(raw).hexdigest())
    return records


def evidence_fingerprint(evidence, dependency_paths=None):
    """Hash canonical file and font digest records from the compiler or disk."""
    if not isinstance(evidence, dict) or evidence.keys() != {"files", "fonts"}:
        return None
    if dependency_paths is not None and (
            not isinstance(evidence["files"], dict) or evidence["files"].keys() != dependency_paths.keys()):
        return None
    canonical = {}
    files, remaining = HTML_INPUT_LIMITS
    for kind, records in evidence.items():
        if not isinstance(records, dict) or len(records) > files:
            return None
        files -= len(records)
        mapped = canonical[kind] = {}
        for name, pair in records.items():
            if (not isinstance(name, str) or len(name.encode("utf-8", errors="surrogatepass")) > MAX_EVIDENCE_PATH
                    or not Path(name).is_absolute() or not isinstance(pair, (list, tuple))
                    or len(pair) != 2):
                return None
            size, digest = pair
            if (type(size) is not int or not 0 <= size <= remaining
                    or not isinstance(digest, str) or not re.fullmatch("[a-f0-9]{64}", digest)):
                return None
            if kind == "files" and dependency_paths is not None:
                name = dependency_paths[name]
            remaining -= size
            if mapped.setdefault(name, (size, digest)) != (size, digest):
                return None
    encoded = json.dumps(canonical, sort_keys=True, separators=(",", ":")).encode()
    return "v1:" + hashlib.sha256(encoded).hexdigest()


def disk_evidence_fingerprint(records):
    return evidence_fingerprint({
        kind: {name: (len(raw), digest) for name, (raw, digest) in values.items()}
        for kind, values in records.items()
    })


def input_fingerprint(project, dependencies, *, overrides=None):
    """Content changes count as edits; compiler binaries and mtimes do not."""
    result = hashlib.sha256()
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


def compiler_fonts(root, fonts, *, probe=None):
    """Resolve Typst's explicit font paths, or its inherited paths when absent."""
    inherited = os.environ.get("TYPST_FONT_PATHS", "")
    paths = fonts or (Path(path) for path in inherited.split(os.pathsep) if path)
    if probe is None:
        return tuple((root / font).resolve() for font in paths)
    return tuple(probe((root / font).resolve, strict=True) for font in paths)


def compiler_executable(executable, probe):
    # Match which() for POSIX executables while charging each PATH candidate.
    name = str(Path(executable).expanduser())
    if os.path.dirname(name):
        candidates = (name,)
    else:
        candidates = (os.path.join(folder, name) for folder in os.get_exec_path())
    for candidate in candidates:
        if probe(os.access, candidate, os.F_OK | os.X_OK) and not probe(os.path.isdir, candidate):
            return probe(Path(candidate).resolve, strict=True)
    return None


def executable_identity(stat):
    return (stat.st_dev, stat.st_ino, stat.st_ctime_ns, stat.st_mtime_ns, stat.st_size)


def source_signature(project, dependencies=(), *, budget=None, font_files=None):
    """Stat compiler inputs; never recursively enumerate the user's project."""
    result = []
    paths = _input_paths(project, dependencies)
    probe = budget.probe if budget else lambda operation, *args, **kw: operation(*args, **kw)

    def directory_entries(path):
        with probe(os.scandir, path) as entries:
            while (entry := probe(next, entries, None)) is not None:
                yield entry

    executables = set()
    for executable in (
        project.compiler,
        getattr(project, "engine", None) or os.environ.get("FLOW_TEST_ENGINE") or os.environ.get("FLOW_ENGINE_PATH"),
    ):
        if executable:
            if budget:
                resolved = compiler_executable(executable, probe)
            else:
                name = shutil.which(str(Path(executable).expanduser()))
                resolved = Path(name).resolve() if name else None
            if resolved is not None:
                executables.add(resolved)
    paths.update(executables)
    # Fonts are not included in Typst's dependency JSON. Enumerate only the
    # explicitly configured font roots.
    for root in compiler_fonts(project.root, project.fonts, probe=probe if budget else None):
        paths.add(root)
        folders = [root] if probe(root.is_dir) else []
        if font_files is not None and not folders:
            font_files.add(root)  # Typst accepts any extension for explicit files.
        while folders:
            folder = folders.pop()
            try:
                for entry in directory_entries(folder):
                    if probe(entry.is_dir):
                        if not entry.name.startswith(".") and not probe(entry.is_symlink):
                            folders.append(Path(entry.path))
                        elif font_files is not None:
                            # The compiler may follow or index these directories.
                            raise ValueError("Unverified configured font directory")
                    elif Path(entry.name).suffix.lower() in FONT_SUFFIXES:
                        paths.add(Path(entry.path))
                        if font_files is not None:
                            font_files.add(Path(entry.path))
            except OSError:
                if budget is not None:
                    raise
    # Directory entry names detect newly created imports. Metadata-only changes
    # (for example a File Provider timestamp update) are not new compiler input.
    # Enumerate only known parents, without opening their children's contents.
    paths.update(path.parent for path in list(paths))
    for path in paths:
        try:
            info = probe(path.stat)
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
