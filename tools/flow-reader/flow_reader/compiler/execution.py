"""Raw compiler execution; acceptance and source mutation belong to callers.

Requests describe one invocation, not an authorization to publish its output.
Browser executors must capture these filesystem inputs before offering a job.
"""
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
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


@dataclass(frozen=True)
class CompileResult:
    returncode: int
    stderr: str
    artifact: bytes | None
    dependencies: tuple[str, ...]
    elapsed_seconds: float
    executor: Literal["browser", "server"] | None = None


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
        output = work / ("document." + request.target)
        dependencies = work / "dependencies.json"
        # Keep the Reader fallback within one CPU job alongside the native preview.
        command = [request.compiler, "compile", "--jobs", "1", "--root", str(request.root),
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
        command.extend([str(request.entry) if request.entry is not None else "-", str(output)])
        if request.cancellation is None:
            result = subprocess.run(command, input=request.source, text=True,
                                    capture_output=True, cwd=request.root, timeout=request.timeout)
        else:
            result = request.cancellation.run(command, input=request.source,
                                              cwd=request.root, timeout=request.timeout)
        inputs = tuple(json.loads(dependencies.read_text())["inputs"]) if dependencies.exists() else ()
        return CompileResult(result.returncode, result.stderr,
                             output.read_bytes() if result.returncode == 0 else None,
                             inputs, time.monotonic() - started)
