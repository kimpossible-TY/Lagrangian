"""Fail-closed client for the resident `flow-engine reader-compile` (`reader-compile-v1`) worker."""
from __future__ import annotations

import atexit
import base64
import json
import os
from pathlib import Path
import selectors
import shutil
import signal
import subprocess
import tempfile
import threading
import time

from flow_reader.compiler.execution import (
    CompileCancellation,
    CompileCancelled,
    CompileRequest,
    CompileResult,
    local_compile,
)
from flow_reader.compiler.packages import package_cache_root

PROTOCOL_VERSION = "reader-compile-v1"
SOURCE_MAP_OPERATION = "compile-source-map"
PROBE_TIMEOUT_SECONDS = 10
DEFAULT_IDLE_TIMEOUT_SECONDS = 300.0
DEFAULT_MAX_UNIVERSES = 4
DEFAULT_MAX_RSS_MB = 2560
POLL_SLICE_SECONDS = 0.05
MAX_RESPONSE_BYTES = 16 * 1024 * 1024

_PROBE_LOCK = threading.Lock()
_PROBE_CACHE: dict[tuple[str, int, int], frozenset[str]] = {}

_SHARED_LOCK = threading.Lock()
_SHARED_DAEMONS: dict[str, "ResidentCompileDaemon"] = {}


class ResidentCompileError(ValueError):
    """Fail-closed error from a selected `reader-compile-v1`-capable engine."""


def clear_probe_cache() -> None:
    """Clear cached capability probes and shared test daemons."""
    with _PROBE_LOCK:
        _PROBE_CACHE.clear()
    with _SHARED_LOCK:
        daemons = list(_SHARED_DAEMONS.values())
        _SHARED_DAEMONS.clear()
    for daemon in daemons:
        daemon.close()


def _resolve_candidate_path(candidate: str) -> str | None:
    expanded = str(Path(candidate).expanduser())
    executable = shutil.which(expanded)
    if not executable:
        return None
    try:
        return str(Path(executable).resolve())
    except OSError:
        return None


def _probe_capabilities(executable: str) -> frozenset[str]:
    try:
        info = Path(executable).stat()
    except OSError:
        return frozenset()
    cache_key = (executable, info.st_mtime_ns, info.st_size)
    with _PROBE_LOCK:
        cached = _PROBE_CACHE.get(cache_key)
    if cached is not None:
        return cached
    capabilities = frozenset()
    try:
        cancellation = CompileCancellation()
        result = cancellation.run(
            [executable, "reader-compile", "capability"], input=None, cwd=None,
            timeout=PROBE_TIMEOUT_SECONDS,
        )
        if result.returncode == 0:
            try:
                payload = json.loads(result.stdout)
                operations = payload.get("operations") if isinstance(payload, dict) else None
                if (isinstance(operations, list) and payload.get("protocol") == PROTOCOL_VERSION
                        and all(isinstance(operation, str) for operation in operations)):
                    capabilities = frozenset([PROTOCOL_VERSION, *operations])
            except ValueError:
                pass
        if not capabilities:
            help_result = cancellation.run(
                [executable, "reader-compile", "--help"], input=None, cwd=None,
                timeout=PROBE_TIMEOUT_SECONDS,
            )
            if (help_result.returncode == 0
                    and PROTOCOL_VERSION in (help_result.stdout + "\n" + help_result.stderr)):
                capabilities = frozenset([PROTOCOL_VERSION])
    except (OSError, subprocess.SubprocessError):
        pass
    with _PROBE_LOCK:
        _PROBE_CACHE[cache_key] = capabilities
    return capabilities


def resolve_compile_executable(explicit: str | None = None, *, allow_default: bool = False) -> str | None:
    """Resolve a `reader-compile-v1`-capable `flow-engine` path, or None if unavailable."""
    candidates: list[str] = []
    if explicit:
        candidates.append(explicit)
    else:
        for env_var in ("FLOW_TEST_ENGINE", "FLOW_ENGINE_PATH"):
            value = os.environ.get(env_var)
            if value:
                candidates.append(value)
                break
        if not candidates and allow_default:
            from flow_reader.services.edit_location import resolve_engine
            try:
                candidates.append(resolve_engine(None))
            except ValueError:
                return None

    for candidate in candidates:
        resolved = _resolve_candidate_path(candidate)
        if resolved and PROTOCOL_VERSION in _probe_capabilities(resolved):
            return resolved
    return None


def shared_compile_daemon(explicit: str | None = None, *, allow_default: bool = False) -> "ResidentCompileDaemon | None":
    """Return a process-cached `ResidentCompileDaemon` for standalone compilation callers."""
    resolved = resolve_compile_executable(explicit, allow_default=allow_default)
    if resolved is None:
        return None
    with _SHARED_LOCK:
        daemon = _SHARED_DAEMONS.get(resolved)
        if daemon is None or daemon.closed:
            daemon = ResidentCompileDaemon(resolved)
            _SHARED_DAEMONS[resolved] = daemon
        return daemon


def selected_compile_executor(project):
    if project.execute is local_compile:
        return shared_compile_daemon(project.engine) or local_compile
    return project.execute


def resident_compile_available(project) -> bool:
    executor = selected_compile_executor(project)
    return (callable(getattr(executor, "compile_and_audit", None))
            or isinstance(getattr(executor, "fallback", None), ResidentCompileDaemon))


def _close_all_shared_daemons() -> None:
    with _SHARED_LOCK:
        daemons = list(_SHARED_DAEMONS.values())
        _SHARED_DAEMONS.clear()
    for daemon in daemons:
        daemon.close()


atexit.register(_close_all_shared_daemons)


class ResidentCompileDaemon:
    """Serialized NDJSON client owning one bounded `flow-engine reader-compile serve` process.

    Requests serialize under `_request_lock`. Cancellation or timeout immediately
    terminates the worker's process group so subsequent requests spawn a clean
    worker without stale shadow state. Idle workers reap automatically after
    `idle_timeout` seconds.
    """

    def __init__(
        self,
        executable: str,
        *,
        jobs: int | None = None,
        max_universes: int = DEFAULT_MAX_UNIVERSES,
        max_rss_mb: int = DEFAULT_MAX_RSS_MB,
        idle_timeout: float = DEFAULT_IDLE_TIMEOUT_SECONDS,
    ):
        self.executable = executable
        self.jobs = jobs
        self.max_universes = max(1, int(max_universes))
        self.max_rss_mb = max(0, int(max_rss_mb))
        self.idle_timeout = float(idle_timeout)
        self._request_lock = threading.Lock()
        self._proc_lock = threading.Lock()
        self._process: subprocess.Popen | None = None
        self._idle_timer: threading.Timer | None = None
        self._last_used = 0.0
        self._sequence = 0
        self.closed = False

    @staticmethod
    def _terminate_group(process: subprocess.Popen) -> None:
        try:
            if process.poll() is None:
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except (ProcessLookupError, PermissionError):
                    pass
                try:
                    process.wait(timeout=0.5)
                except subprocess.TimeoutExpired:
                    pass
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass
        finally:
            for pipe in (process.stdin, process.stdout, process.stderr):
                if pipe is not None:
                    try:
                        pipe.close()
                    except OSError:
                        pass

    def _cancel_idle_timer_locked(self) -> None:
        if self._idle_timer is not None:
            self._idle_timer.cancel()
            self._idle_timer = None

    def _schedule_idle_timer_locked(self) -> None:
        self._cancel_idle_timer_locked()
        if self.closed or self._process is None or self.idle_timeout <= 0:
            return
        timer = threading.Timer(self.idle_timeout, self._reap_if_idle)
        timer.daemon = True
        self._idle_timer = timer
        timer.start()

    def _reap_if_idle(self) -> None:
        if not self._request_lock.acquire(blocking=False):
            return
        try:
            with self._proc_lock:
                if self._process is None or self.closed:
                    return
                if time.monotonic() - self._last_used < self.idle_timeout * 0.95:
                    self._schedule_idle_timer_locked()
                    return
                proc = self._process
                self._process = None
                self._cancel_idle_timer_locked()
            self._terminate_group(proc)
        finally:
            self._request_lock.release()

    def _ensure_process_locked(self) -> subprocess.Popen:
        with self._proc_lock:
            if self.closed:
                raise ResidentCompileError("Resident compile daemon is closed")
            if self._process is not None and self._process.poll() is None:
                self._cancel_idle_timer_locked()
                return self._process
            if self._process is not None:
                self._terminate_group(self._process)
                self._process = None
            command = [
                self.executable,
                "reader-compile",
                "serve",
                "--max-universes",
                str(self.max_universes),
                "--max-rss-mb",
                str(self.max_rss_mb),
            ]
            if self.jobs is not None:
                command.extend(["--jobs", str(self.jobs)])
            try:
                proc = subprocess.Popen(
                    command,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    bufsize=0,
                    start_new_session=True,
                )
            except OSError as error:
                raise ResidentCompileError(f"Failed to start flow-engine reader-compile: {error}") from error
            self._process = proc
            return proc

    def _kill_current_process(self) -> None:
        with self._proc_lock:
            self._cancel_idle_timer_locked()
            proc = self._process
            self._process = None
        if proc is not None:
            self._terminate_group(proc)

    def _send_transaction(
        self,
        payload: dict,
        *,
        timeout: float,
        cancellation: CompileCancellation | None = None,
    ) -> dict:
        if cancellation is not None:
            cancellation.check()
        deadline = time.monotonic() + timeout
        # Wait for the serialized worker slot while still honoring cancellation and timeout.
        while True:
            if cancellation is not None:
                cancellation.check()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise subprocess.TimeoutExpired(self.executable, timeout)
            if self._request_lock.acquire(timeout=min(POLL_SLICE_SECONDS, remaining)):
                break

        rotate_after = False
        try:
            if cancellation is not None:
                cancellation.check()
            proc = self._ensure_process_locked()
            self._sequence += 1
            request_id = f"req-{self._sequence}"
            line = (json.dumps({**payload, "id": request_id}, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
            try:
                assert proc.stdin is not None and proc.stdout is not None
                stdin = proc.stdin.fileno()
                os.set_blocking(stdin, False)
                view = memoryview(line)
                with selectors.DefaultSelector() as selector:
                    selector.register(stdin, selectors.EVENT_WRITE)
                    while view:
                        if cancellation is not None:
                            cancellation.check()
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise subprocess.TimeoutExpired(self.executable, timeout)
                        if not selector.select(timeout=min(POLL_SLICE_SECONDS, remaining)):
                            continue
                        try:
                            written = os.write(stdin, view)
                        except BlockingIOError:
                            continue
                        if written <= 0:
                            raise ResidentCompileError("flow-engine reader-compile closed stdin")
                        view = view[written:]

                buffer = bytearray()
                with selectors.DefaultSelector() as selector:
                    selector.register(proc.stdout.fileno(), selectors.EVENT_READ)
                    while True:
                        if cancellation is not None:
                            cancellation.check()
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise subprocess.TimeoutExpired(self.executable, timeout)
                        events = selector.select(timeout=min(POLL_SLICE_SECONDS, remaining))
                        if not events:
                            if proc.poll() is not None:
                                raise ResidentCompileError(
                                    f"flow-engine reader-compile exited unexpectedly ({proc.returncode})"
                                )
                            continue
                        chunk = os.read(proc.stdout.fileno(), 65536)
                        if not chunk:
                            stderr_tail = b""
                            if proc.stderr is not None:
                                try:
                                    os.set_blocking(proc.stderr.fileno(), False)
                                    stderr_tail = os.read(proc.stderr.fileno(), 4096)
                                except OSError:
                                    pass
                            detail = stderr_tail.decode("utf-8", errors="replace").strip()
                            raise ResidentCompileError(
                                f"flow-engine reader-compile closed stdout unexpectedly"
                                + (f": {detail}" if detail else "")
                            )
                        buffer.extend(chunk)
                        if len(buffer) > MAX_RESPONSE_BYTES:
                            raise ResidentCompileError("flow-engine reader-compile response exceeded size bound")
                        newline = buffer.find(b"\n")
                        if newline >= 0:
                            raw_line = bytes(buffer[:newline])
                            break
            except (CompileCancelled, subprocess.TimeoutExpired, OSError, ResidentCompileError):
                self._kill_current_process()
                raise

            try:
                response = json.loads(raw_line.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as error:
                self._kill_current_process()
                raise ResidentCompileError(f"Malformed JSON from reader-compile: {error}") from error

            if not isinstance(response, dict) or response.get("id") != request_id:
                self._kill_current_process()
                raise ResidentCompileError("Mismatched response frame from reader-compile")

            rotate_after = bool(response.get("restartRecommended"))
            if not response.get("ok"):
                raise ResidentCompileError(
                    str(response.get("error") or "flow-engine reader-compile rejected request")
                )
            return response
        finally:
            if rotate_after:
                self._kill_current_process()
            else:
                with self._proc_lock:
                    self._last_used = time.monotonic()
                    self._schedule_idle_timer_locked()
            self._request_lock.release()

    @staticmethod
    def _build_common_fields(request: CompileRequest) -> dict:
        overlays = []
        for rel_path, content in request.overlays:
            try:
                overlays.append({"path": rel_path, "content": bytes(content).decode("utf-8")})
            except UnicodeDecodeError:
                overlays.append({
                    "path": rel_path,
                    "contentBase64": base64.b64encode(bytes(content)).decode("ascii"),
                })
        fields: dict = {
            "root": str(request.root.resolve()),
            "packagePath": str(request.packages.resolve()),
            "packageCachePath": str(package_cache_root()),
            "target": request.target,
            "fonts": [str(font.resolve()) for font in request.fonts],
            "ignoreSystemFonts": not request.system_fonts,
            "inputs": [[str(k), str(v)] for k, v in request.inputs],
            "overlays": overlays,
        }
        if request.timestamp is not None:
            fields["creationTimestamp"] = int(request.timestamp)
        if request.entry is not None:
            fields["entry"] = str(request.entry)
        else:
            fields["source"] = request.source
        return fields

    def __call__(self, request: CompileRequest) -> CompileResult:
        started = time.monotonic()
        with tempfile.TemporaryDirectory(prefix="flow-resident-") as temporary:
            out_path = Path(temporary) / f"document.{request.target}"
            payload = {
                "op": "compile",
                **self._build_common_fields(request),
                "outputPath": str(out_path),
            }
            response = self._send_transaction(
                payload,
                timeout=request.timeout,
                cancellation=request.cancellation,
            )
            returncode = int(response.get("returncode", 1))
            stderr = str(response.get("stderr") or "")
            deps = tuple(str(item) for item in (response.get("dependencies") or ()))
            artifact = None
            if returncode == 0:
                if not out_path.is_file():
                    raise ResidentCompileError("reader-compile succeeded without writing outputPath")
                artifact = out_path.read_bytes()
            return CompileResult(
                returncode=returncode,
                stderr=stderr,
                artifact=artifact,
                dependencies=deps,
                elapsed_seconds=time.monotonic() - started,
                executor="resident",
            )

    def compile_and_audit(
        self,
        request: CompileRequest,
        normalized_output: Path,
        *,
        validate_only: bool = False,
    ) -> tuple[CompileResult, str | None, dict | None, float]:
        """Run fused HTML compilation + in-memory normalization/audit in one transaction."""
        if request.target != "html":
            raise ValueError("compile_and_audit only supports HTML targets")
        started = time.monotonic()
        payload = {
            "op": "compile-and-audit",
            **self._build_common_fields(request),
            "normalizedOutputPath": str(normalized_output),
            "validateOnly": bool(validate_only),
        }
        preliminary_path = None
        if self.supports_source_maps and not request.overlays and not validate_only:
            preliminary_path = normalized_output.with_name("preliminary-source-map.json")
            payload["preliminaryMapPath"] = str(preliminary_path)
        response = self._send_transaction(
            payload,
            timeout=request.timeout,
            cancellation=request.cancellation,
        )
        returncode = int(response.get("returncode", 1))
        stderr = str(response.get("stderr") or "")
        deps = tuple(str(item) for item in (response.get("dependencies") or ()))
        compile_seconds = round((response.get("compileMillis") or 0) / 1000.0, 3)
        audit_seconds = round((response.get("auditMillis") or 0) / 1000.0, 3)
        revision = response.get("revision")
        audit_report = response.get("auditReport")
        if returncode == 0:
            if not normalized_output.is_file() or not isinstance(revision, str) or not isinstance(audit_report, dict):
                raise ResidentCompileError("reader-compile compile-and-audit returned incomplete audit metadata")
            if preliminary_path is not None:
                try:
                    preliminary = json.loads(preliminary_path.read_text(encoding="utf-8"))
                    if not isinstance(preliminary, dict):
                        raise ValueError("Invalid preliminary source-map schema")
                except (OSError, ValueError) as error:
                    raise ResidentCompileError("Invalid preliminary source map from resident compiler") from error
                if preliminary:
                    audit_report = {**audit_report, "sourceMap": preliminary,
                                    "sourceMapStatus": "partial", "sourceMapProvisional": True}
        result = CompileResult(
            returncode=returncode,
            stderr=stderr,
            artifact=None,
            dependencies=deps,
            elapsed_seconds=compile_seconds or (time.monotonic() - started),
            executor="resident",
        )
        return result, revision, audit_report, audit_seconds

    @property
    def supports_source_maps(self) -> bool:
        return SOURCE_MAP_OPERATION in _probe_capabilities(self.executable)

    def compile_source_map(self, request, sources, carriers_path, baseline_path, work):
        """Compile carriers in an isolated warm universe and extract the map in memory."""
        overlays = []
        for index, (relative, source) in enumerate(sources.items()):
            if request.cancellation is not None:
                request.cancellation.check()
            path = work / f"carrier-{index}.typ"
            path.write_text(source, encoding="utf-8")
            overlays.append({"path": relative.as_posix(), "contentPath": str(path)})
        output = work / "source-map-result.json"
        response = self._send_transaction(
            {
                **self._build_common_fields(request),
                "op": SOURCE_MAP_OPERATION,
                "overlays": overlays,
                "sourceMap": {
                    "baselinePath": str(baseline_path),
                    "carriersPath": str(carriers_path),
                },
                "outputPath": str(output),
            },
            timeout=request.timeout,
            cancellation=request.cancellation,
        )
        return response, output

    def close(self) -> None:
        self.closed = True
        self._kill_current_process()
