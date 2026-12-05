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

from flow_reader.compiler.inputs import compiler_fonts, shadow_sources


class CompileCancelled(Exception):
    """The request owner withdrew optional compilation; this is not a failure."""


def stop_compile_process(process, grace_seconds=1):
    # Recovery processes lead their own session. Kill the group even if its
    # leader exits on TERM: a child may ignore TERM and keep pipes open.
    def signal_group(sig):
        try:
            os.killpg(process.pid, sig)
        except ProcessLookupError:
            pass
        except PermissionError as error:
            # Darwin can reject a signal while the leader is exiting but
            # before it becomes waitable. Require a confirmed exit.
            try:
                process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                raise error from None

    signal_group(signal.SIGTERM)
    try:
        process.wait(timeout=grace_seconds)
    except subprocess.TimeoutExpired:
        pass
    finally:
        signal_group(signal.SIGKILL)
    process.wait(timeout=3)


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

    def request_cancel(self):
        """Revoke execution immediately without waiting for process teardown."""
        self._cancelled.set()

    def cancel(self):
        self.request_cancel()
        with self._lock:
            if self._process is not None:
                stop_compile_process(self._process)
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
                    stop_compile_process(process)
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
    if not pure.parts or ".." in pure.parts:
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
    capture_input_evidence: bool = False
    cancellation: CompileCancellation | None = field(default=None, compare=False, repr=False)

    def __post_init__(self):
        if (self.entry is None) == (self.source is None):
            raise ValueError("Compile exactly one entry or stdin source")
        if self.target not in {"html", "pdf"}:
            raise ValueError("Unsupported compiler target")
        if self.timeout <= 0:
            raise ValueError("Compilation needs a positive timeout")
        normalized = {}
        for rel_path, payload in self.overlays:
            pure = _validate_overlay_path(rel_path)
            if not isinstance(payload, (bytes, bytearray)):
                raise ValueError("Overlay payload must be bytes")
            key = pure.as_posix()
            if key in normalized:
                raise ValueError(f"Duplicate overlay path: {key}")
            normalized[key] = bytes(payload)
        object.__setattr__(self, "overlays", tuple(normalized.items()))
        object.__setattr__(self, "fonts", compiler_fonts(self.root, self.fonts))
        if self.timestamp is None and (epoch := os.environ.get("SOURCE_DATE_EPOCH")) is not None:
            digits = epoch[1:] if epoch.startswith(("-", "+")) else epoch
            if not digits.isascii() or not digits.isdecimal():
                raise ValueError("SOURCE_DATE_EPOCH must be an integer timestamp")
            timestamp = int(epoch)
            if not -(2 ** 63) <= timestamp < 2 ** 63:
                raise ValueError("SOURCE_DATE_EPOCH is out of range")
            object.__setattr__(self, "timestamp", timestamp)


@dataclass(frozen=True)
class CompileResult:
    returncode: int
    stderr: str
    artifact: bytes | None
    dependencies: tuple[str, ...]
    elapsed_seconds: float
    executor: Literal["browser", "server", "resident"] | None = None
    input_evidence: dict | None = None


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
            if effective_entry is not None:
                entry_path = effective_root / effective_entry
                resolved_entry = entry_path.resolve()
                rel_entry = resolved_entry.relative_to(effective_root)
                if entry_path.is_relative_to(effective_root) and ".." not in entry_path.parts:
                    rel_entry = entry_path.relative_to(effective_root)
                # Typst canonicalizes its entry before checking the compiler root.
                if rel_entry not in overlay_map:
                    overlay_map[rel_entry] = resolved_entry.read_bytes()
                effective_entry = overlay_root / rel_entry
            shadow_sources(effective_root, overlay_root, overlay_map)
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
