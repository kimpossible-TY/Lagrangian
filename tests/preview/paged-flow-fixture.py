"""Run the exact engine and registered Reader together in an isolated fixture."""

import argparse
from contextlib import ExitStack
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
                            node("Unmapped proof step", "missing-proof", at=start + 1)])
        sections.append({"section_id": prefix, "subsection_id": prefix, "title": f"{title} section",
                         "summary": "", "lines": [start, start + 4],
                         "nodes": [node(f"{title} proof group", f"{prefix}-section",
                                        children=targets, kind="beat")]})
    return {"schema_version": 1, "files": [{"file": "main.typ", "title": "Paged Flow",
                                           "sections": sections}]}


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
        for name in ("fixture", "other", "absent"):
            project = root / name
            project.mkdir()
            (project / "main.typ").write_text(source)
            if name != "absent":
                flow = project / ".lagrangian"
                flow.mkdir()
                (flow / "chapter-flow.json").write_text(json.dumps(flow_map(source)))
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

        project = root / "fixture"
        log = root / "preview.log"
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
        port = int(match[1])
        routes = ("fixture", "mismatch", "absent", "unregistered")
        proxy = PreviewProxy([{"id": name, "port": port} for name in routes])
        handler = handler_for_reader(
            states, None, None, capability="fixture", previews=proxy,
            preview_parents={"fixture": "fixture", "other": "mismatch", "absent": "absent"},
        )
        with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
            print(json.dumps({"port": server.server_port, "enginePort": port}), flush=True)
            try:
                server.serve_forever()
            except KeyboardInterrupt:
                pass


if __name__ == "__main__":
    main()
