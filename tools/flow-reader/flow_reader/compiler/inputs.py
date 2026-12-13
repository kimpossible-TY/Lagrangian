"""Bounded filesystem signatures for accepted compiler inputs."""
import hashlib
import json
import os
from collections import deque
from pathlib import Path
import re
import shutil
import stat

MAX_SOURCE_BYTES = 2 * 1024 * 1024
HTML_INPUT_LIMITS = (1024, 32 * 1024 * 1024)
HTML_INPUT_FINGERPRINT_PREFIX = "v2:"
MAX_EVIDENCE_PATH = 4096
FONT_SUFFIXES = {".ttf", ".otf", ".ttc", ".otc"}


class MetadataBudget:
    def __init__(self, entries):
        self.remaining = entries
        self.directories = {}
        self.identities = {}

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        for fd, _ in self.directories.values():
            os.close(fd)
        self.directories.clear()
        self.identities.clear()

    def probe(self, operation, *args, **kwargs):
        if self.remaining <= 0:
            raise ValueError("Compiler metadata scan exceeds the entry limit")
        self.remaining -= 1
        return operation(*args, **kwargs)

    def _directory(self, path, info=None):
        if path not in self.directories:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
            parent = self.directories[path.parent][0] if path != path.parent else None
            fd = self.probe(os.open, path.name or "/", flags, dir_fd=parent)
            try:
                actual = self.probe(os.fstat, fd)
                if info is not None and executable_identity(actual)[:2] != executable_identity(info)[:2]:
                    raise ValueError("Compiler directory changed during lookup")
            except BaseException:
                os.close(fd)
                raise
            self.directories[path] = fd, actual
        return self.directories[path]

    def _resolve(self, path, strict):
        # Use single-component, no-follow lookups, including on link targets.
        path = Path(path)
        root = Path("/")
        if path.anchor != "/" or len(os.fsencode(path)) > MAX_EVIDENCE_PATH:
            raise ValueError("Unsupported compiler input path")
        if path in self.directories:
            return path, self.directories[path][1]
        current = root
        self._directory(root)
        parts = deque(path.parts[1:])
        links = 0
        while parts:
            name = parts.popleft()
            if name == "..":
                current = current.parent
                continue
            candidate = current / name
            if candidate in self.directories:
                current = candidate
                continue
            parent = self.directories[current][0]
            try:
                info = self.probe(os.stat, name, dir_fd=parent, follow_symlinks=False)
            except FileNotFoundError:
                if strict:
                    raise
                # Optional roots may be absent. Never guess through a missing
                # component followed by '..'.
                if ".." in parts:
                    raise ValueError("Unverified compiler path")
                return candidate.joinpath(*parts), None
            if stat.S_ISLNK(info.st_mode):
                links += 1
                if links > 40:
                    raise ValueError("Compiler path exceeds the symlink limit")
                self.remember(candidate, info)
                raw = self.probe(os.readlink, name, dir_fd=parent)
                if raw != "/" and raw.endswith(("/", "/.")):
                    raise ValueError("Unsupported compiler symlink")
                target = Path(raw)
                if target.is_absolute():
                    if target.anchor != "/":
                        raise ValueError("Unsupported compiler symlink")
                    current = root
                parts.extendleft(reversed(target.parts[1:] if target.is_absolute() else target.parts))
                continue
            if stat.S_ISDIR(info.st_mode):
                self._directory(candidate, info)
                current = candidate
                continue
            if parts:
                raise NotADirectoryError(candidate)
            return candidate, info
        return current, self.directories[current][1]

    def resolve(self, path, *, strict=True):
        return self._resolve(path, strict)[0]

    def stat(self, path):
        resolved, info = self._resolve(path, True)
        if not stat.S_ISDIR(info.st_mode):
            self.remember(resolved, info)
        return info

    def remember(self, path, info):
        identity = executable_identity(info)
        if self.identities.setdefault(path, identity) != identity:
            raise ValueError("Compiler input changed during scan")

    def scandir(self, path):
        resolved = self.resolve(path)
        fd = self.directories[resolved][0]
        self.remember(resolved, self.probe(os.fstat, fd))
        return self.probe(os.scandir, fd)

    def recheck(self):
        """Revalidate read bytes and the directory/link bindings used to open them."""
        for path, (_, info) in self.directories.items():
            if path == path.parent:
                continue
            parent = self.directories[path.parent][0]
            actual = self.probe(os.stat, path.name, dir_fd=parent, follow_symlinks=False)
            if executable_identity(info)[:2] != executable_identity(actual)[:2]:
                raise ValueError("Compiler directory changed during scan")
        for path, identity in self.identities.items():
            if path == path.parent:
                actual = self.probe(os.fstat, self.directories[path][0])
            else:
                parent = self.directories[path.parent][0]
                actual = self.probe(os.stat, path.name, dir_fd=parent, follow_symlinks=False)
            if executable_identity(actual) != identity:
                raise ValueError("Compiler input changed during scan")


def read_bounded_input(path, remaining, budget):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    parent = budget.directories[path.parent][0]
    descriptor = budget.probe(os.open, path.name, flags, dir_fd=parent)
    try:
        before = budget.probe(os.fstat, descriptor)
        if not stat.S_ISREG(before.st_mode) or before.st_size > remaining:
            raise ValueError("Unsupported or oversized compiler input")
        with os.fdopen(descriptor, "rb", closefd=False) as stream:
            raw = stream.read(before.st_size)
        after = budget.probe(os.fstat, descriptor)
        if len(raw) != before.st_size or executable_identity(before) != executable_identity(after):
            raise ValueError("Compiler input changed during read")
        budget.remember(path, after)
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
            resolved = budget.resolve(name)
            key = str(resolved if kind == "files" else name)
            if key in records[kind]:
                continue
            raw = read_bounded_input(resolved, remaining, budget)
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
    return HTML_INPUT_FINGERPRINT_PREFIX + hashlib.sha256(encoded).hexdigest()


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


def compiler_fonts(root, fonts, *, budget=None):
    """Resolve Typst's explicit font paths, or its inherited paths when absent."""
    inherited = os.environ.get("TYPST_FONT_PATHS", "")
    paths = fonts or (Path(path) for path in inherited.split(os.pathsep) if path)
    if budget is None:
        return tuple((root / font).resolve() for font in paths)
    return tuple(budget.resolve(root / font) for font in paths)


def compiler_executable(executable, budget):
    # Match which() for POSIX executables while charging each PATH candidate.
    name = str(Path(executable).expanduser())
    if os.path.dirname(name):
        candidates = (name,)
    else:
        candidates = (os.path.join(folder, name) for folder in os.get_exec_path())
    for candidate in candidates:
        try:
            path, info = budget._resolve(candidate, True)
        except FileNotFoundError:
            continue
        if stat.S_ISDIR(info.st_mode):
            continue
        parent = budget.directories[path.parent][0]
        if budget.probe(os.access, path.name, os.X_OK, dir_fd=parent, follow_symlinks=False):
            budget.remember(path, info)
            return path
    return None


def executable_identity(stat):
    return (stat.st_dev, stat.st_ino, stat.st_ctime_ns, stat.st_mtime_ns, stat.st_size)


def source_signature(project, dependencies=(), *, budget=None, font_files=None):
    """Stat compiler inputs; never recursively enumerate the user's project."""
    result = []
    paths = _input_paths(project, dependencies)
    stat_path = budget.stat if budget else Path.stat

    def directory_entries(path):
        with (budget.scandir(path) if budget else os.scandir(path)) as entries:
            if budget is None:
                yield from entries
            else:
                while (entry := budget.probe(next, entries, None)) is not None:
                    yield entry

    executables = set()
    for executable in (
        project.compiler,
        getattr(project, "engine", None) or os.environ.get("FLOW_TEST_ENGINE") or os.environ.get("FLOW_ENGINE_PATH"),
    ):
        if executable:
            if budget:
                resolved = compiler_executable(executable, budget)
            else:
                name = shutil.which(str(Path(executable).expanduser()))
                resolved = Path(name).resolve() if name else None
            if resolved is not None:
                executables.add(resolved)
    paths.update(executables)
    # Fonts are not included in Typst's dependency JSON. Enumerate only the
    # explicitly configured font roots.
    for root in compiler_fonts(project.root, project.fonts, budget=budget):
        paths.add(root)
        is_dir = stat.S_ISDIR(budget.stat(root).st_mode) if budget else root.is_dir()
        folders = [root] if is_dir else []
        if font_files is not None and not folders:
            font_files.add(root)  # Typst accepts any extension for explicit files.
        while folders:
            folder = folders.pop()
            try:
                for entry in directory_entries(folder):
                    path = folder / entry.name
                    if budget:
                        # Typst font enumeration may otherwise follow links
                        # beyond the set of files the signature can attest to.
                        parent = budget.directories[folder][0]
                        info = budget.probe(os.stat, entry.name, dir_fd=parent, follow_symlinks=False)
                        if stat.S_ISLNK(info.st_mode):
                            raise ValueError("Unverified configured font symlink")
                        is_dir = stat.S_ISDIR(info.st_mode)
                    else:
                        is_dir = entry.is_dir()
                    if is_dir:
                        if not entry.name.startswith(".") and (budget or not entry.is_symlink()):
                            folders.append(path)
                        elif font_files is not None:
                            # The compiler may follow or index these directories.
                            raise ValueError("Unverified configured font directory")
                    elif Path(entry.name).suffix.lower() in FONT_SUFFIXES:
                        paths.add(path)
                        if font_files is not None:
                            font_files.add(path)
            except OSError:
                if budget is not None:
                    raise
    # Directory entry names detect newly created imports. Metadata-only changes
    # (for example a File Provider timestamp update) are not new compiler input.
    # Enumerate only known parents, without opening their children's contents.
    paths.update(path.parent for path in list(paths))
    for path in paths:
        try:
            info = stat_path(path)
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
