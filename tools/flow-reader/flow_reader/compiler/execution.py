"""Raw compiler execution; acceptance and source mutation belong to callers.

Requests describe one invocation, not an authorization to publish its output.
Browser executors must capture these filesystem inputs before offering a job.
"""
from dataclasses import dataclass, field
import json
import os
from pathlib import Path, PurePosixPath
import signal
import subprocess
import tempfile
import threading
import time
from typing import Literal, Protocol


class CompileCancelled(Exception):
    """The request owner withdrew optional compilation; this is not a failure."""


class CompileCancellation:
    """Own a compile operation's subprocess group, including cancellation during start.

    Cancellation never needs the Reader publication lock. Creation, registration
    and teardown share a lock so cancel cannot return with an unowned process.
    """

    def __init__(self):
        self._cancelled = threading.Event()
        self._lock = threading.Lock()
        self._process = None

    @property
    def cancelled(self):
        return self._cancelled.is_set()

    def check(self):
        if self.cancelled:
            raise CompileCancelled()

    @staticmethod
    def _stop(process):
        # Recovery processes lead their own session. Kill the group even if its
        # leader exits on TERM: a child may ignore TERM and keep pipes open.
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            process.wait(timeout=1)
        except subprocess.TimeoutExpired:
            pass
        finally:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        process.wait(timeout=3)

    def request_cancel(self):
        """Revoke execution immediately without waiting for process teardown."""
        self._cancelled.set()

    def cancel(self):
        self.request_cancel()
        with self._lock:
            if self._process is not None:
                self._stop(self._process)
                self._process = None

    def run(self, command, *, input, cwd, timeout):
        with self._lock:
            self.check()
            process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                       stderr=subprocess.PIPE, text=True, cwd=cwd,
                                       start_new_session=True)
            self._process = process
        try:
            # cancel() can set the event during Popen. Recheck after publishing
            # the handle under the same lock before allowing compilation to run.
            with self._lock:
                self.check()
            stdout, stderr = process.communicate(input, timeout=timeout)
            self.check()
            return subprocess.CompletedProcess(command, process.returncode, stdout, stderr)
        except BaseException:
            with self._lock:
                if self._process is process:
                    self._stop(process)
                    self._process = None
            self.check()
            raise
        finally:
            with self._lock:
                self._process = None
            process.stdin.close()
            process.stdout.close()
            process.stderr.close()


def _validate_overlay_path(relative: str) -> PurePosixPath:
    if not isinstance(relative, str) or not relative or relative.startswith("/"):
        raise ValueError("Overlay path must be a non-empty relative workspace path")
    pure = PurePosixPath(relative)
    if any(part in {"", ".", ".."} for part in pure.parts):
        raise ValueError(f"Invalid overlay path: {relative}")
    return pure


@dataclass(frozen=True)
class CompileRequest:
    compiler: str
    root: Path
    packages: Path
    target: Literal["html", "pdf"]
    entry: Path | None = None
    source: str | None = None
    fonts: tuple[Path, ...] = ()
    inputs: tuple[tuple[str, str], ...] = ()
    overlays: tuple[tuple[str, bytes], ...] = ()
    timeout: float = 90
    system_fonts: bool = True
    timestamp: int | None = None
    purpose: str = "compile"
    cancellation: CompileCancellation | None = field(default=None, compare=False, repr=False)

    def __post_init__(self):
        if (self.entry is None) == (self.source is None):
            raise ValueError("Compile exactly one entry or stdin source")
        if self.target not in {"html", "pdf"}:
            raise ValueError("Unsupported compiler target")
        if self.timeout <= 0:
            raise ValueError("Compilation needs a positive timeout")
        seen = set()
        for rel_path, payload in self.overlays:
            pure = _validate_overlay_path(rel_path)
            if not isinstance(payload, (bytes, bytearray)):
                raise ValueError("Overlay payload must be bytes")
            key = pure.as_posix()
            if key in seen:
                raise ValueError(f"Duplicate overlay path: {key}")
            seen.add(key)


@dataclass(frozen=True)
class CompileResult:
    returncode: int
    stderr: str
    artifact: bytes | None
    dependencies: tuple[str, ...]
    elapsed_seconds: float
    executor: Literal["browser", "server", "resident"] | None = None


class CompileExecutor(Protocol):
    def __call__(self, request: CompileRequest) -> CompileResult: ...


def font_arguments(fonts, work):
    """Expose explicit font files to the directory-searching Typst CLI."""
    arguments = []
    for index, font in enumerate(fonts):
        if font.is_file():
            directory = work / f"font-{index}"
            directory.mkdir()
            (directory / font.name).symlink_to(font.resolve())
            font = directory
        arguments.extend(["--font-path", str(font)])
    return arguments


def _materialize_overlay_root(root: Path, destination: Path, overlays: dict[Path, bytes]) -> None:
    destination.mkdir()

    def populate(original: Path, target: Path, prefix: Path = Path()) -> None:
        existing_names = set()
        for child in original.iterdir():
            name = prefix / child.name
            existing_names.add(child.name)
            if name in overlays:
                (target / child.name).write_bytes(overlays[name])
            elif any(name in ovl.parents for ovl in overlays):
                (target / child.name).mkdir()
                populate(child, target / child.name, name)
            else:
                (target / child.name).symlink_to(child, target_is_directory=child.is_dir())
        for ovl, data in overlays.items():
            if ovl.parent == prefix and ovl.name not in existing_names:
                (target / ovl.name).write_bytes(data)
            elif prefix in ovl.parents:
                rel_child = ovl.relative_to(prefix).parts[0]
                if rel_child not in existing_names:
                    existing_names.add(rel_child)
                    sub = target / rel_child
                    sub.mkdir(exist_ok=True)

    populate(root, destination)
    for ovl, data in overlays.items():
        dest_file = destination / ovl
        if not dest_file.exists():
            dest_file.parent.mkdir(parents=True, exist_ok=True)
            dest_file.write_bytes(data)


def local_compile(request: CompileRequest) -> CompileResult:
    """Run the existing CLI in an isolated output directory with bounded lifetime."""
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="flow-execute-") as temporary:
        work = Path(temporary)
        effective_root = request.root.resolve()
        effective_entry = request.entry
        overlay_root = None
        if request.overlays:
            overlay_map = {Path(_validate_overlay_path(rel).as_posix()): bytes(data)
                           for rel, data in request.overlays}
            overlay_root = (work / "overlay-root").resolve()
            _materialize_overlay_root(effective_root, overlay_root, overlay_map)
            if effective_entry is not None:
                rel_entry = effective_entry.resolve().relative_to(effective_root)
                effective_entry = overlay_root / rel_entry
            effective_root = overlay_root
        output = work / ("document." + request.target)
        dependencies = work / "dependencies.json"
        # Keep the Reader fallback within one CPU job alongside the native preview.
        command = [request.compiler, "compile", "--jobs", "1", "--root", str(effective_root),
                   "--package-path", str(request.packages), "--deps", str(dependencies)]
        if request.target == "html":
            command.extend(["--features", "html"])
        if not request.system_fonts:
            command.append("--ignore-system-fonts")
        if request.timestamp is not None:
            command.extend(["--creation-timestamp", str(request.timestamp)])
        command.extend(font_arguments(request.fonts, work))
        for key, value in request.inputs:
            command.extend(["--input", key + "=" + value])
        command.extend([str(effective_entry) if effective_entry is not None else "-", str(output)])
        if request.cancellation is None:
            result = subprocess.run(command, input=request.source, text=True,
                                    capture_output=True, cwd=effective_root, timeout=request.timeout)
        else:
            result = request.cancellation.run(command, input=request.source,
                                              cwd=effective_root, timeout=request.timeout)
        raw_inputs = tuple(json.loads(dependencies.read_text())["inputs"]) if dependencies.exists() else ()
        if overlay_root is not None:
            real_root = request.root.resolve()
            rebased = []
            for item in raw_inputs:
                p = Path(item)
                if p.name != "<stdin>":
                    resolved = (overlay_root / p).resolve() if not p.is_absolute() else p.resolve()
                    if resolved.is_relative_to(overlay_root):
                        p = real_root / resolved.relative_to(overlay_root)
                rebased.append(str(p))
            inputs = tuple(rebased)
        else:
            inputs = raw_inputs
        return CompileResult(result.returncode, result.stderr,
                             output.read_bytes() if result.returncode == 0 else None,
                             inputs, time.monotonic() - started)
