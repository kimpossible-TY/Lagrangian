"""Run the exact engine and registered Reader together in an isolated fixture."""

import argparse
from contextlib import ExitStack
import hashlib
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import re
import subprocess
import tempfile
import time

from flow_reader.compiler.project import Project
from flow_reader.server.preview_proxy import PreviewProxy
from flow_reader.server.routing import handler_for_reader
from flow_reader.server.state import ReaderState


def flow_map(source):
    lines = {line.rsplit("<", 1)[1][:-1]: index for index, line in enumerate(source.splitlines(), 1)
             if line.startswith("=") and line.endswith(">")}

    def node(title, label, *, children=(), kind="proof_step", at=None):
        line = lines[label] if at is None else at
        return {"id": title, "kind": kind, "role": "move", "title": title,
                "lines": [line, line], "label": label, "gist": "", "refs": [],
                "children": list(children)}

    sections = []
    for prefix, title in (("first", "First"), ("second", "Second")):
        start = lines[f"{prefix}-section"]
        proof = node(f"{title} proof step", f"{prefix}-proof")
        targets = [proof]
        if prefix == "second":
            targets.extend([node("Ambiguous proof step", "duplicate-proof"),
                            node("Unmapped proof step", "missing-proof", at=start + 1),
                            node("Wrong line proof step", f"{prefix}-proof", at=start + 1)])
        sections.append({"section_id": prefix, "subsection_id": prefix, "title": f"{title} section",
                         "summary": "", "lines": [start, start + 4],
                         "nodes": [node(f"{title} proof group", f"{prefix}-section",
                                        children=targets, kind="beat")]})
    return {"schema_version": 1, "entry": "main.typ", "files": [
        {"file": "main.typ", "title": "Paged Flow", "sections": sections,
         "source_hash": hashlib.sha256(source.encode()).hexdigest()},
    ]}


def preview_port(stack, engine, project, log):
    with log.open("w") as output:
        preview = subprocess.Popen(
            [engine, "preview", "main.typ", "--root", str(project), "--no-open",
             "--follow-system-theme", "--data-plane-host=127.0.0.1:0",
             "--control-plane-host=127.0.0.1:0"],
            cwd=project, stdout=output, stderr=output,
        )

    def stop():
        preview.terminate()
        try:
            preview.wait(timeout=5)
        except subprocess.TimeoutExpired:
            preview.kill()
            preview.wait()

    stack.callback(stop)
    deadline = time.monotonic() + 20
    while not (match := re.search(r"Data plane server listening on: 127\.0\.0\.1:(\d+)",
                                  log.read_text())):
        if preview.poll() is not None or time.monotonic() >= deadline:
            raise RuntimeError(log.read_text())
        time.sleep(0.05)
    return int(match[1])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("engine", type=Path)
    options = parser.parse_args()
    engine = options.engine.resolve(strict=True)
    fixture = Path(__file__).with_name("fixtures") / "paged-flow.typ"
    source = fixture.read_text()
    with tempfile.TemporaryDirectory(prefix="paged-flow-fixture-") as tmp, ExitStack() as stack:
        root = Path(tmp).resolve()
        packages = root / "packages"
        packages.mkdir()
        states = {}
        routes = ("fixture", "mismatch", "absent", "stale", "recompiled", "unregistered")
        for name in routes:
            project = root / name
            project.mkdir()
            (project / "main.typ").write_text(source)
            if name != "absent":
                flow = project / ".lagrangian"
                flow.mkdir()
                metadata = flow_map(source)
                if name == "recompiled":
                    section = metadata["files"][0]["sections"][0]
                    section["nodes"].append({
                        "id": "old-unlabelled", "kind": "beat", "role": "move",
                        "title": "Old unlabeled target", "lines": [5, 5], "label": None,
                        "gist": "", "refs": [], "children": [],
                    })
                    # The same line points to different content in both accepted readers.
                    (project / "main.typ").write_text(source.replace(
                        "First section <first-section>", "Replacement section <first-section>"))
                (flow / "chapter-flow.json").write_text(json.dumps(metadata))
            if name == "unregistered":
                continue
            state = ReaderState(
                Project(project, Path("main.typ"), packages, engine=str(engine)),
                root / f"{name}-output", "", False,
            )
            stack.callback(state.close)
            state.paged_flow_enabled = True
            state.compile()
            if not state.revision or not state.report.get("contentGatePassed"):
                log = state.output / "compile.log"
                raise RuntimeError(f"{state.report}\n{log.read_text() if log.exists() else ''}")
            states[name] = state
        (root / "stale" / "main.typ").write_text(source.replace("visible destination", "new destination"))

        ports = {name: preview_port(stack, engine, root / ("fixture" if name == "mismatch" else name),
                                    root / f"{name}.log") for name in routes}
        proxy = PreviewProxy([{"id": name, "port": port} for name, port in ports.items()])
        stack.callback(proxy.close)
        handler = handler_for_reader(
            states, None, None, capability="fixture", previews=proxy,
            preview_parents={name: name for name in states},
        )
        with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
            print(json.dumps({"port": server.server_port, "enginePort": ports["fixture"]}), flush=True)
            try:
                server.serve_forever()
            except KeyboardInterrupt:
                pass


if __name__ == "__main__":
    main()
