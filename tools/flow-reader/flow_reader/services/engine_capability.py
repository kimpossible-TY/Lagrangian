"""Shared executable discovery and cached Reader engine capability negotiation."""

from functools import lru_cache
import json
import os
from pathlib import Path
import shutil
import subprocess

from flow_reader.compiler.execution import CompileCancellation
from flow_reader.compiler.inputs import executable_identity


def resolve_capable_engine(explicit, subcommand, protocol, *, allow_default=False, describe=False):
    candidate = explicit or os.environ.get("FLOW_TEST_ENGINE") or os.environ.get("FLOW_ENGINE_PATH")
    if not candidate and allow_default:
        from flow_reader.services.edit_location import resolve_engine
        try:
            candidate = resolve_engine()
        except ValueError:
            return None
    if not candidate:
        return None
    executable = shutil.which(str(Path(candidate).expanduser()))
    if not executable:
        return None
    try:
        resolved = str(Path(executable).resolve())
    except OSError:
        return None
    return resolved if engine_operations(resolved, subcommand, protocol, describe=describe) is not None else None


def engine_operations(executable, subcommand, protocol, *, describe=False):
    """Return operations when capable, an empty set for help-only support, or None."""
    try:
        path = Path(executable)
        identity = executable_identity(path.stat())
        operations = _probe(executable, subcommand, protocol, describe, identity)
        return operations if executable_identity(path.stat()) == identity else None
    except OSError:
        return None


@lru_cache(maxsize=128)
def _probe(executable, subcommand, protocol, describe, identity):
    def run(argument):
        return CompileCancellation().run(
            [executable, subcommand, argument], input=None, cwd=None, timeout=10,
        )

    try:
        if describe:
            result = run("capability")
            if result.returncode == 0:
                try:
                    payload = json.loads(result.stdout)
                except ValueError:
                    payload = None
                if isinstance(payload, dict) and payload.get("protocol") == protocol:
                    operations = payload.get("operations")
                    if isinstance(operations, list) and all(isinstance(op, str) for op in operations):
                        return frozenset(operations)
        result = run("--help")
        if result.returncode == 0 and protocol in (result.stdout + "\n" + result.stderr):
            return frozenset()
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def clear_engine_probe_cache():
    _probe.cache_clear()
