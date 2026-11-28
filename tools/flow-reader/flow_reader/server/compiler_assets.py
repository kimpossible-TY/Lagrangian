"""Validate and expose only the two generated, content-identified compiler files."""
import gzip
import hashlib
import json
from pathlib import Path
from urllib.parse import parse_qs

from flow_reader.server.http import IMMUTABLE, accepts_gzip


class CompilerAssets:
    def __init__(self, directory):
        directory = Path(directory).resolve()
        manifest = json.loads((directory / "manifest.json").read_text())
        files = manifest.get("files", {})
        if manifest.get("schemaVersion") != 1 or set(files) != {"compiler.js", "compiler_bg.wasm"}:
            raise ValueError("Invalid browser compiler manifest")
        self.payloads = {}
        for name, expected in files.items():
            path = directory / name
            if not path.resolve().is_relative_to(directory):
                raise ValueError("Browser compiler assets do not match their manifest")
            data = path.read_bytes()
            if hashlib.sha256(data).hexdigest() != expected:
                raise ValueError("Browser compiler assets do not match their manifest")
            self.payloads[name] = data
        self.digests = files
        self.compressed = {name: gzip.compress(data, mtime=0) for name, data in self.payloads.items()}
        self.engine = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()
        if manifest.get("engine") != self.engine:
            raise ValueError("Invalid browser compiler identity")
        self.routes = {"/compiler-assets/" + name: (directory / name,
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
