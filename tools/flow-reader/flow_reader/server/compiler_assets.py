"""Validate and expose only the two generated, content-identified compiler files.

Hashes are verified on initialization via bounded streaming reads; raw and gzip
buffers are loaded lazily and shared across ReaderStates to avoid duplicating
multi-megabyte WASM buffers per configured document.
"""
from collections.abc import Mapping
from functools import lru_cache
import gzip
import hashlib
import json
from pathlib import Path
from threading import Lock
from urllib.parse import parse_qs

from flow_reader.server.http import IMMUTABLE, accepts_gzip

_raw_lock = Lock()
_gzip_lock = Lock()


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(65536):
            digest.update(chunk)
    return digest.hexdigest()


@lru_cache(maxsize=4)
def _cached_raw(path_str: str, expected_sha256: str) -> bytes:
    path = Path(path_str)
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != expected_sha256:
        raise ValueError("Browser compiler assets do not match their manifest")
    return data


@lru_cache(maxsize=4)
def _cached_gzip(path_str: str, expected_sha256: str) -> bytes:
    with _raw_lock:
        data = _cached_raw(path_str, expected_sha256)
    return gzip.compress(data, mtime=0)


class _LazyAssetMap(Mapping):
    """Dict-compatible read-only view backed by process-shared lazy asset loaders."""

    def __init__(self, paths: dict[str, Path], digests: dict[str, str], loader, lock):
        self._paths = paths
        self._digests = digests
        self._loader = loader
        self._lock = lock

    def __getitem__(self, key: str) -> bytes:
        path = self._paths[key]
        # Serialize the first cache fill as lru_cache only synchronizes its entries.
        with self._lock:
            return self._loader(str(path), self._digests[key])

    def __iter__(self):
        return iter(self._paths)

    def __len__(self) -> int:
        return len(self._paths)


class CompilerAssets:
    def __init__(self, directory):
        directory = Path(directory).resolve()
        manifest = json.loads((directory / "manifest.json").read_text())
        files = manifest.get("files", {})
        if manifest.get("schemaVersion") != 1 or set(files) != {"compiler.js", "compiler_bg.wasm"}:
            raise ValueError("Invalid browser compiler manifest")
        self._paths = {}
        for name, expected in files.items():
            path = (directory / name).resolve()
            if not path.is_relative_to(directory) or not path.is_file():
                raise ValueError("Browser compiler assets do not match their manifest")
            if _sha256_file(path) != expected:
                raise ValueError("Browser compiler assets do not match their manifest")
            self._paths[name] = path
        self.digests = dict(files)
        self.payloads = _LazyAssetMap(self._paths, self.digests, _cached_raw, _raw_lock)
        self.compressed = _LazyAssetMap(self._paths, self.digests, _cached_gzip, _gzip_lock)
        self.engine = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()
        if manifest.get("engine") != self.engine:
            raise ValueError("Invalid browser compiler identity")
        self.routes = {"/compiler-assets/" + name: (self._paths[name],
                       "application/wasm" if name.endswith(".wasm") else "text/javascript; charset=utf-8")
                       for name in files}

    def response(self, path, query, headers):
        name = path.rsplit("/", 1)[-1]
        pins = parse_qs(query, keep_blank_values=True)
        pinned = (pins.get("engine") == [self.engine] or pins.get("v") == [self.digests[name]])
        compressed = accepts_gzip(headers)
        # A representation-specific validator keeps identity and gzip distinct.
        etag = '"' + self.digests[name] + ("-gzip" if compressed else "") + '"'
        return ((self.compressed if compressed else self.payloads)[name], self.routes[path][1],
                compressed, IMMUTABLE if pinned else "public, max-age=0, must-revalidate", etag)

    def config(self):
        return {"enabled": True, "engine": self.engine, "moduleURL": "compiler-assets/compiler.js",
                "wasmURL": "compiler_bg.wasm"}
