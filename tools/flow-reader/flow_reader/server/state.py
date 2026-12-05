"""Atomic publication and status of the last accepted saved document."""
from collections import OrderedDict
from dataclasses import replace
import gzip
import hashlib
import json
from pathlib import Path
import tempfile
import threading
import time
from flow_reader.compiler.build import compile_document_source_map, compile_project
from flow_reader.compiler.execution import CompileCancellation, CompileCancelled, local_compile
from flow_reader.compiler.inputs import artifact_signature, input_fingerprint, source_signature
from flow_reader.compiler.project import document_identity
from flow_reader.compiler.source_map import SourceCarrierCache
from flow_reader.document.sections import BodyIndex, attach_source_map, split_document
from flow_reader.errors import RevisionChanged
from flow_reader.rendering.service import DynamicRenderer
from flow_reader.services.codex_context import FocusStore
from flow_reader.services.compile_daemon import ResidentCompileDaemon, resolve_compile_executable
from flow_reader.services.selection import SelectionActions
from flow_reader.services.editor_sync import EditorAttachments, NeovimEditor, UNSPECIFIED_EDITOR
from flow_reader.services.navigation import SavedSourceNavigation
from flow_reader.services.edit_location import SharedEditLocation
from flow_reader.services.source_history import source_snapshots
from flow_reader.services.source_mapping import edit_location
from flow_reader.services.accepted_snapshot import AcceptedSnapshot
from flow_reader.services.paged_flow import HTML_INPUT_LIMITS, accepted_paged_inputs, paged_payload
from flow_reader.services.chapter_flow import ChapterFlowStore, resolve_flow_map
from flow_reader.services.cross_project_refs import CatalogAvailability, PreviewImportCache
from flow_reader.services.html_kernel import resolve_kernel
from flow_reader.services.home_shared import atomic_write_bytes


def event_property(name):
    """Publish assignments under the same lock as accepted document state."""
    private = "_" + name

    def get(state):
        return getattr(state, private, None)

    def set_value(state, value):
        with state.events:
            setattr(state, private, value)
            state.notify_event()

    return property(get, set_value)


class ReaderState:
    revision = event_property("revision")
    compiling = event_property("compiling")
    report = event_property("report")
    bundle = event_property("bundle")
    closed = event_property("closed")

    def __init__(self, project, output, original_url, allow_incomplete, focus_file=None,
                 *, editor_server=None, nvim="nvim", change_file=None, source_history=None,
                 compile_daemon=None, chat_provider=None, chat_data=None,
                 source_map_retry_delay=0.0):
        self.project = project
        self.flow = ChapterFlowStore(project.root)
        self._flow_cache = None
        self._flow_lock = threading.RLock()
        self.output = output
        self.original_url = original_url
        self.allow_incomplete = allow_incomplete
        self.editor_server = editor_server
        self.editor = NeovimEditor(editor_server, executable=nvim) if editor_server else None
        self.document_id = document_identity(project.root, project.entry)
        self.focus = FocusStore(focus_file or output / "focus.json", project, self.document_id)
        self.editor_attachments = EditorAttachments(output, self.document_id, self.focus.service)
        self.source_history = source_history
        self.shared_edit = (source_history.location if source_history else
                            SharedEditLocation(project.root, project.entry, change_file))
        self.shared_edit_stamp = None
        self.lock = threading.RLock()
        self.events = threading.Condition(self.lock)
        self.event_version = 0
        self._watch_condition = threading.Condition()
        self._watch_pending = False
        self._watch_fast = False
        self._staged_compile = None
        self.catalog_availability = CatalogAvailability()
        self.cross_project_imports = PreviewImportCache()
        self._paragraph_chat = None
        self.chat_provider, self.chat_data = chat_provider, chat_data
        self.accepted_inputs = None
        self.paged_inputs = None
        self.paged_flow_enabled = False
        self.report = {}
        self.document = None
        self.compressed = None
        self.revision = None
        self.compiling = False
        self.closed = False
        self.source_map_retry_delay = source_map_retry_delay
        self.source_map_timer = None
        self._source_map_thread = None
        self.source_map_cancellation = None
        self.source_map_attempted = set()
        self.source_carriers = SourceCarrierCache()
        self.source_stamp = None
        self.renderer = DynamicRenderer(self)
        self.selection = SelectionActions(self)
        self.navigation = SavedSourceNavigation(self)
        self.prewarm = False
        self.graphics = {}
        self.canvases = []
        self.decorations = {}
        self.bundle = None
        self.section_compressed = {}
        self.changed_sections = None
        self.asset_snapshots = OrderedDict()
        self.asset_compressed_snapshots = OrderedDict()
        self.manifest_json = None
        self.manifest_compressed = None
        self.dependencies = set()
        self.accepted_dependencies = set()
        self.watch_stamp = None
        self._owned_compile_daemon = None
        if compile_daemon is None and project.execute is local_compile:
            resolved_daemon = resolve_compile_executable(project.engine)
            if resolved_daemon is not None:
                self._owned_compile_daemon = ResidentCompileDaemon(resolved_daemon)
                compile_daemon = self._owned_compile_daemon
        if compile_daemon is not None and project.execute is local_compile:
            self.project = replace(project, execute=compile_daemon)
        try:
            self.dependencies.update(json.loads((output / "report.json").read_text()).get("dependencies", []))
        except (OSError, ValueError):
            pass

    def notify_event(self):
        with self.events:
            self.event_version += 1
            self.events.notify_all()

    def wait_for_event(self, version, timeout):
        with self.events:
            self.events.wait_for(lambda: self.event_version != version or self.closed, timeout)
            return self.event_version

    def stage_verified_compile(self, artifact):
        with self.lock:
            self._staged_compile = artifact

    def wake_watch(self, *, fast=True):
        condition = getattr(self, "_watch_condition", None)
        if condition is None:
            return
        with condition:
            self._watch_pending = True
            if fast:
                self._watch_fast = True
            condition.notify_all()

    def wait_for_watch(self, stopped, timeout=1.0):
        condition = getattr(self, "_watch_condition", None)
        if condition is None:
            stopped.wait(timeout)
            return False
        deadline = time.monotonic() + timeout
        with condition:
            while not stopped.is_set() and not self.closed:
                if self._watch_pending:
                    fast = self._watch_fast
                    self._watch_pending = False
                    self._watch_fast = False
                    return fast
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                condition.wait(min(remaining, 0.2))
            return False

    def wait_for_source_map(self, timeout=None):
        deadline = None if timeout is None else time.monotonic() + timeout
        while True:
            with self.lock:
                timer = getattr(self, "_source_map_thread", None) or self.source_map_timer
            if timer is None:
                return True
            remaining = None if deadline is None else max(0.0, deadline - time.monotonic())
            if remaining == 0.0 and timer.is_alive():
                return False
            timer.join(remaining)
            if timer.is_alive():
                return False
            with self.lock:
                if getattr(self, "_source_map_thread", None) is timer and not timer.is_alive():
                    self._source_map_thread = None

    def cache_assets(self, revision, assets, compressed=None):
        """Retain compressed SVGs for exactly the same bounded revision window."""
        if compressed is None:
            compressed = {
                key: gzip.compress(data, compresslevel=6, mtime=0)
                for key, data in assets.items()
                if key.endswith(".svg")
            }
        with self.lock:
            self.asset_snapshots[revision] = assets
            self.asset_compressed_snapshots[revision] = compressed
            while len(self.asset_snapshots) > 3:
                expired, _ = self.asset_snapshots.popitem(last=False)
                self.asset_compressed_snapshots.pop(expired, None)

    def compressed_asset(self, identifier):
        with self.lock:
            # Native inline SVGs can enter the raw snapshots without precompression.
            # Raw snapshots own both lookup order and the compressed cache lifetime.
            for revision in list(self.asset_compressed_snapshots):
                if revision not in self.asset_snapshots:
                    del self.asset_compressed_snapshots[revision]
            for revision, assets in self.asset_snapshots.items():
                if identifier in assets:
                    compressed = self.asset_compressed_snapshots.setdefault(revision, {})
                    if identifier not in compressed:
                        compressed[identifier] = gzip.compress(assets[identifier], compresslevel=6, mtime=0)
                    return compressed[identifier]
            return None

    def _build_publication_payload(self, document, revision, source_map,
                                   source_navigation_map, dependencies):
        """Build identical transport payloads for initial and recovered mappings."""
        project = getattr(self, "project", None)
        kernel = resolve_kernel(getattr(project, "engine", None))
        if kernel is not None:
            self._last_publish_kernel = "rust"
            self.output.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix="publish-", dir=self.output) as temporary:
                doc_path = Path(temporary) / "document.html"
                doc_path.write_bytes(document)
                bundle, gz = kernel.split_document_kernel(
                    doc_path,
                    revision,
                    gzip_output=True,
                    source_map=source_map,
                    source_nav_map=source_navigation_map,
                    work_dir=Path(temporary),
                )
            # Older kernels carry labels in HTML but not split-document metadata.
            for section, content in bundle.documents.items():
                index = BodyIndex(content.decode("utf-8"))
                index.feed(index.source)
                for label, (target, _) in index.flow_labels.items():
                    bundle.flow_labels.setdefault(label, {"target": target, "section": section})
            bundle.manifest["documentID"] = self.document_id
            bundle.manifest["service"] = self.focus.service
            edit_stamp = self.shared_edit.stamp()
            bundle.manifest["lastChange"] = self.shared_change(bundle, dependencies)
            compressed = gz["document"]
            sections = gz["sections"]
            assets = gz["assets"]
            manifest = json.dumps(bundle.manifest, ensure_ascii=False).encode()
            return (
                bundle, edit_stamp, compressed, sections, assets, manifest,
                gzip.compress(manifest, compresslevel=6, mtime=0),
            )
        self._last_publish_kernel = "python"
        bundle = split_document(document.decode(), revision, source_map=source_map,
                                source_navigation_map=source_navigation_map)
        bundle.manifest["documentID"] = self.document_id
        bundle.manifest["service"] = self.focus.service
        edit_stamp = self.shared_edit.stamp()
        bundle.manifest["lastChange"] = self.shared_change(bundle, dependencies)
        compressed = gzip.compress(document, compresslevel=6, mtime=0)
        sections = {key: gzip.compress(value, compresslevel=6, mtime=0) for key, value in bundle.documents.items()}
        assets = {
            key: gzip.compress(data, compresslevel=6, mtime=0)
            for key, data in bundle.assets.items()
            if key.endswith(".svg")
        }
        manifest = json.dumps(bundle.manifest, ensure_ascii=False).encode()
        return (
            bundle, edit_stamp, compressed, sections, assets, manifest,
            gzip.compress(manifest, compresslevel=6, mtime=0),
        )

    def _snapshot_artifact_digest(self, inputs, source_stamp):
        """Bind persisted snapshots to full artifact_signature plus compiler/reader config."""
        payload = {
            "artifact": (inputs, source_stamp),
            "semanticCanvases": bool(self.project.semantic_canvases),
            "allowIncomplete": bool(self.allow_incomplete),
            "compiler": str(self.project.compiler),
            "packages": str(self.project.packages),
            "fonts": list(map(str, self.project.fonts)),
        }
        return hashlib.sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()

    def load_result(self, source_stamp, *, dependencies=None, persisted=None, compiled_inputs=None):
        active_deps = self.dependencies if dependencies is None else set(dependencies)
        report = json.loads((self.output / "report.json").read_text())
        accepted = report["exitCode"] == 0 and (report["contentGatePassed"] or self.allow_incomplete)
        if persisted is not None and not accepted:
            return False
        if accepted:
            # Dynamic CeTZ programs can change without changing placeholder HTML.
            # The served revision therefore includes the accepted input snapshot.
            report["contentRevision"] = report["revision"]
            report["revision"] = hashlib.sha256(
                (report["revision"] + json.dumps(source_stamp)).encode()).hexdigest()
            document = (self.output / "document.html").read_bytes()
            inputs = compiled_inputs if compiled_inputs is not None else input_fingerprint(
                self.project, active_deps)
            snapshot = {
                "schemaVersion": 3,
                "artifactDigest": self._snapshot_artifact_digest(inputs, source_stamp),
                "contentRevision": report["contentRevision"],
                "documentSHA256": hashlib.sha256(document).hexdigest(),
                "dependencies": sorted(active_deps),
            }
            if persisted is not None and "pagedInputFingerprint" in persisted:
                snapshot["pagedInputFingerprint"] = inputs
            if persisted is not None and snapshot != persisted:
                return False
            if source_stamp != source_signature(self.project, active_deps):
                raise ValueError("Sources changed before Reader publication")
            if self.source_history:
                sources = source_snapshots(self.project, active_deps)
                if source_stamp != source_signature(self.project, active_deps):
                    raise ValueError("Sources changed before Reader history registration")
                self.source_history.seed(sources)
            payload_started = time.monotonic()
            (bundle, edit_stamp, compressed, section_compressed, asset_compressed,
             manifest_json, manifest_compressed) = self._build_publication_payload(
                document, report["revision"], report.get("sourceMap"),
                report.get("sourceNavigationMap"), active_deps)
            publish_seconds = round(time.monotonic() - payload_started, 3)
            publish_kernel = getattr(self, "_last_publish_kernel", "python")
            if isinstance(report.get("timings"), dict):
                report["timings"] = {
                    **report["timings"],
                    "publishSeconds": publish_seconds,
                    "htmlKernel": report["timings"].get("htmlKernel", publish_kernel),
                    "publishHtmlKernel": publish_kernel,
                }
            else:
                report["timings"] = {
                    "publishSeconds": publish_seconds,
                    "htmlKernel": publish_kernel,
                    "publishHtmlKernel": publish_kernel,
                }
            if source_stamp != source_signature(self.project, active_deps):
                raise ValueError("Sources changed before Reader navigation publication")
            paged_inputs = None
            # Legacy cached HTML remains readable, but only a compile that carried
            # verified bytes into publication can establish a reusable paged proof.
            if (self.paged_flow_enabled and report["contentGatePassed"]
                    and (compiled_inputs is not None or "pagedInputFingerprint" in snapshot)):
                paged_inputs = accepted_paged_inputs(self.project, active_deps, inputs)
                if paged_inputs is not None:
                    snapshot["pagedInputFingerprint"] = inputs
        with self.lock:
            cancellation = self._cancel_source_map_recovery()
            self.report = report
            if accepted:
                if self.bundle and self.revision != report["revision"]:
                    before = {item["id"]: item.get("contentHash")
                              for item in self.bundle.manifest["sections"]}
                    after = {item["id"]: item.get("contentHash")
                             for item in bundle.manifest["sections"]}
                    changed = sorted(identifier for identifier in before.keys() | after.keys()
                                     if identifier not in before or identifier not in after
                                     or before[identifier] != after[identifier])
                    self.changed_sections = changed if len(changed) <= 8 else None
                self.dependencies = set(active_deps)
                self.document = document
                self.compressed = compressed
                self.bundle = bundle
                self.shared_edit_stamp = edit_stamp
                self.section_compressed = section_compressed
                self.manifest_json = manifest_json
                self.manifest_compressed = manifest_compressed
                self.cache_assets(report["revision"], bundle.assets, asset_compressed)
                self.revision = report["revision"]
                self.source_stamp = source_stamp
                self.source_map_attempted.intersection_update({(self.revision, self.source_stamp)})
                self.accepted_dependencies = set(active_deps)
                self.accepted_inputs = inputs
                self.paged_inputs = paged_inputs
                self.graphics = report.get("graphics", {})
                self.canvases = report.get("canvases", [])
                self.decorations = report.get("decorations", {})
                self.renderer.invalidate()
                self._schedule_source_map_recovery()
        if cancellation is not None:
            cancellation.cancel()
        if accepted and persisted is None:
            try:
                self._atomic_write_bytes(
                    self.output / "snapshot-meta.json",
                    (json.dumps(snapshot, ensure_ascii=False) + "\n").encode("utf-8"),
                )
            except OSError:
                pass
        return accepted

    def try_restore_snapshot(self):
        """Reuse unchanged persisted output/ snapshot bundle on startup without recompiling."""
        meta_path = self.output / "snapshot-meta.json"
        if not (meta_path.is_file() and (self.output / "report.json").is_file()
                and (self.output / "document.html").is_file()):
            return False
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            if (not isinstance(meta, dict) or meta.get("schemaVersion") != 3
                    or not isinstance(meta.get("dependencies"), list)
                    or any(not isinstance(dep, str) for dep in meta["dependencies"])):
                return False
            deps = set(meta["dependencies"])
            before = source_signature(self.project, deps)
            if not self.load_result(before, dependencies=deps, persisted=meta):
                return False
            with self.lock:
                self.watch_stamp = before
                self.compiling = False
            return True
        except (OSError, ValueError, TypeError, KeyError):
            return False

    def _cancel_source_map_recovery(self):
        """Revoke under self.lock; the caller waits for teardown outside it."""
        if self.source_map_timer is not None:
            self.source_map_timer.cancel()
            self.source_map_timer = None
        cancellation = self.source_map_cancellation
        self.source_map_cancellation = None
        if cancellation is not None:
            cancellation.request_cancel()
        return cancellation

    def _schedule_source_map_recovery(self):
        """Schedule once reading can use the accepted document, under self.lock."""
        key = (self.revision, self.source_stamp)
        frozen = self.report.get("compileInputs", {})
        has_frozen = (frozen.get("timestamp") is not None
                      and isinstance(frozen.get("systemFonts"), bool))
        if (self.closed or self.compiling or not self.bundle or self.source_map_timer is not None
                or not has_frozen
                or (self.report.get("sourceMapStatus") not in {"pending", "unavailable"}
                    and not self.report.get("sourceMapProvisional"))
                or key in self.source_map_attempted):
            return
        cancellation = CompileCancellation()
        timer = threading.Timer(self.source_map_retry_delay, self._recover_source_map,
                                args=(key, cancellation))
        timer.daemon = True
        self.source_map_timer = timer
        self._source_map_thread = timer
        self.source_map_cancellation = cancellation
        timer.start()

    def _recover_source_map(self, key, cancellation):
        timer = threading.current_thread()
        try:
            with self.lock:
                if (self.closed or self.source_map_timer is not timer
                        or key != (self.revision, self.source_stamp)):
                    return
                snapshot = AcceptedSnapshot.capture(self, key[0])
                if snapshot is None or not snapshot.current(self):
                    return
                self.source_map_attempted.add(key)
                document, report = self.document, dict(self.report)
            frozen = report.get("compileInputs", {})
            if frozen.get("timestamp") is None or not isinstance(frozen.get("systemFonts"), bool):
                return
            # Overlay preparation, compiler execution and payload construction must
            # not hold up requests for the already accepted document.
            disk_report = json.loads((self.output / "report.json").read_text())
            recovered = compile_document_source_map(
                self.project, self.output, snapshot.dependencies, document.decode(),
                timestamp=frozen["timestamp"], system_fonts=frozen["systemFonts"],
                cancellation=cancellation,
                baseline_passages=snapshot.bundle.passages,
                carrier_cache=self.source_carriers)
            sm_timings = recovered.pop("sourceMapTimings", None)
            if sm_timings is not None:
                report_timings = dict(report.get("timings") or {})
                report_timings["sourceMap"] = sm_timings
                report["timings"] = report_timings
                disk_timings = dict(disk_report.get("timings") or {})
                disk_timings["sourceMap"] = sm_timings
                disk_report["timings"] = disk_timings
            provisional = report.pop("sourceMapProvisional", False)
            disk_report.pop("sourceMapProvisional", None)
            if recovered.get("sourceMapStatus") not in {"verified", "partial"}:
                terminal = "partial" if provisional else recovered.get("sourceMapStatus", "unavailable")
                report["sourceMapStatus"] = terminal
                disk_report["sourceMapStatus"] = terminal
                with tempfile.TemporaryDirectory(prefix="source-map-report-", dir=self.output) as temporary:
                    staged_report = Path(temporary) / "report.json"
                    staged_report.write_text(json.dumps(disk_report, ensure_ascii=False, indent=2) + "\n")
                    with self.lock:
                        if (self.closed or self.source_map_timer is not timer
                                or self.bundle is not snapshot.bundle or not snapshot.current(self)):
                            return
                        staged_report.replace(self.output / "report.json")
                        self.report = report
                return
            report.update(recovered)
            disk_report.update(recovered)
            attach_started = time.monotonic()
            bundle = attach_source_map(snapshot.bundle, report.get("sourceMap"),
                                       report.get("sourceNavigationMap"))
            edit_stamp = self.shared_edit.stamp()
            bundle.manifest["lastChange"] = self.shared_change(bundle, snapshot.dependencies)
            manifest = json.dumps(bundle.manifest, ensure_ascii=False).encode()
            manifest_compressed = gzip.compress(manifest, compresslevel=6, mtime=0)
            attach_seconds = round(time.monotonic() - attach_started, 3)
            for target_report in (report, disk_report):
                target_timings = dict(target_report.get("timings") or {})
                target_timings["sourceMapAttachSeconds"] = attach_seconds
                target_report["timings"] = target_timings
            # Preserve the on-disk report's revision/contentRevision schema. Only
            # mapping fields change; the served revision also stays unchanged.
            with tempfile.TemporaryDirectory(prefix="source-map-report-", dir=self.output) as temporary:
                staged_report = Path(temporary) / "report.json"
                staged_report.write_text(json.dumps(disk_report, ensure_ascii=False, indent=2) + "\n")
                with self.lock:
                    if (self.closed or self.source_map_timer is not timer
                            or self.bundle is not snapshot.bundle or not snapshot.current(self)):
                        return
                    staged_report.replace(self.output / "report.json")
                    self.report = report
                    self.bundle = bundle
                    self.manifest_json = manifest
                    self.manifest_compressed = manifest_compressed
                    self.shared_edit_stamp = edit_stamp
        except (CompileCancelled, OSError, ValueError, RecursionError):
            # Optional recovery never makes an accepted document unavailable.
            pass
        finally:
            with self.lock:
                if self.source_map_timer is timer:
                    self.source_map_timer = None
                    self.source_map_cancellation = None
                if getattr(self, "_source_map_thread", None) is timer:
                    self._source_map_thread = None

    @staticmethod
    def _atomic_write_bytes(destination: Path, content: bytes):
        atomic_write_bytes(destination, content, mode=0o600, prefix=".stage-")

    def _can_reuse_staged_compile(self, staged, before_signature, before_inputs):
        if staged is None or not staged.report.get("contentGatePassed"):
            return False
        if staged.dependencies != self.dependencies:
            return False
        if before_inputs is not None and staged.expected_artifact_signature[0] != before_inputs:
            return False
        if source_signature(self.project, self.dependencies) != before_signature:
            return False
        try:
            current_bytes = staged.path.read_bytes()
        except OSError:
            return False
        return (
            artifact_signature(self.project, self.dependencies, overrides={staged.path: current_bytes})
            == staged.expected_artifact_signature
        )

    def compile(self, *, cancellation=None):
        with self.lock:
            if self.closed or (cancellation is not None and cancellation.cancelled):
                return
            recovery = self._cancel_source_map_recovery()
            staged = self._staged_compile
            self._staged_compile = None
            self.compiling = True
        try:
            if recovery is not None:
                recovery.cancel()
            if cancellation is not None:
                cancellation.check()
            if self.source_history:
                # Save chronology survives failed compilation and has no viewer lifetime.
                self.source_history.observe()
            for attempt in range(3):
                before = source_signature(self.project, self.dependencies)
                before_inputs = input_fingerprint(self.project, self.dependencies) if self.paged_flow_enabled else None
                if cancellation is not None:
                    cancellation.check()
                if attempt == 0 and self._can_reuse_staged_compile(staged, before, before_inputs):
                    report = dict(staged.report)
                    report["sourceMapStatus"] = "pending"
                    timings = dict(report.get("timings") or {})
                    timings["reusedVerifiedHighlight"] = True
                    report["timings"] = timings
                    self.output.mkdir(parents=True, exist_ok=True)
                    (self.output / "compile.log").write_text(staged.compile_log)
                    self._atomic_write_bytes(self.output / "document.html", staged.document)
                    self._atomic_write_bytes(
                        self.output / "report.json",
                        (json.dumps(report, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
                    )
                    after = source_signature(self.project, self.dependencies)
                    self.watch_stamp = before
                    if before != after or (before_inputs is not None and
                                            before_inputs != input_fingerprint(self.project, self.dependencies)):
                        raise ValueError("Sources changed during compilation; waiting for a stable save")
                    self.load_result(after, compiled_inputs=before_inputs)
                    self.watch_stamp = after
                    break
                report = compile_project(self.project, self.output, map_sources=False, cancellation=cancellation)
                if cancellation is not None:
                    cancellation.check()
                discovered = set(report.get("dependencies", []))
                if report["exitCode"] == 0 and discovered != self.dependencies:
                    # A successful compiler owns the complete dependency graph.
                    # Retire removed imports and paths from previous installed
                    # releases before capturing portable browser snapshots.
                    self.dependencies = discovered
                    continue
                self.dependencies.update(discovered)
                frozen = report.get("compileInputs", {})
                has_frozen = (frozen.get("timestamp") is not None
                              and isinstance(frozen.get("systemFonts"), bool))
                if (report.get("exitCode") == 0 and report.get("contentGatePassed")
                        and "sourceMapStatus" not in report and has_frozen):
                    report["sourceMapStatus"] = "pending"
                    self._atomic_write_bytes(
                        self.output / "report.json",
                        (json.dumps(report, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
                    )
                after = source_signature(self.project, self.dependencies)
                self.watch_stamp = before
                if before != after or (before_inputs is not None and
                                            before_inputs != input_fingerprint(self.project, self.dependencies)):
                    raise ValueError("Sources changed during compilation; waiting for a stable save")
                self.load_result(after, compiled_inputs=before_inputs)
                self.watch_stamp = after
                break
            else:
                raise ValueError("The source dependency graph did not stabilize")
        except CompileCancelled:
            return
        except Exception as error:
            with self.lock:
                self.report = {"exitCode": 1, "contentGatePassed": False, "error": str(error),
                               "compiledAt": time.time()}
        finally:
            with self.lock:
                self.compiling = False
                if cancellation is None or not cancellation.cancelled:
                    self._schedule_source_map_recovery()
        if cancellation is not None and cancellation.cancelled:
            return
        if self.prewarm and self.revision and self.report.get("contentGatePassed") and not self.renderer.closed:
            threading.Thread(target=self.renderer.warm, daemon=True).start()

    def shared_change(self, bundle, dependencies):
        edit = self.shared_edit.read()
        if edit["status"] != "located":
            return None
        try:
            location = edit_location(self.project, dependencies, bundle, edit)
        except (OSError, ValueError):
            return None
        if location["status"] != "located":
            return None
        passage = next((part for part in bundle.passages if part["key"] == location.get("key")), None)
        target = location.get("target") or (passage["id"] if passage else None)
        if bundle.manifest["anchors"].get(target) != location["section"]:
            return None
        return {"token": edit["token"], "key": location.get("key"), "target": target,
                "section": location["section"], "revision": bundle.manifest["revision"]}

    def refresh_shared_change(self):
        """The engine may persist its edit after our accepted HTML compilation."""
        with self.lock:
            stamp = self.shared_edit.stamp()
            if self.compiling or not self.bundle or stamp == self.shared_edit_stamp:
                return
            snapshot = AcceptedSnapshot.capture(self, self.revision)
            if snapshot is None or not snapshot.current(self):
                return
            change = self.shared_change(snapshot.bundle, snapshot.dependencies)
            if not snapshot.current(self):
                return
            self.shared_edit_stamp = stamp
            self.bundle.manifest["lastChange"] = change
            self.manifest_json = json.dumps(self.bundle.manifest, ensure_ascii=False).encode()
            self.manifest_compressed = gzip.compress(self.manifest_json, compresslevel=6, mtime=0)
            self.notify_event()

    def public(self):
        self.refresh_shared_change()
        with self._flow_lock:
            self.flow.refresh()
            flow_token = self.flow.token
        with self.lock:
            result = {key: self.report.get(key) for key in (
                "exitCode", "contentGatePassed", "unsupported", "compilerLossWarnings",
                "elapsedSeconds", "compiledAt", "sourceMapStatus",
            )} | {"revision": self.revision, "compiling": self.compiling,
                  "documentID": self.document_id,
                  "flowToken": flow_token,
                  "changeToken": (self.bundle.manifest.get("lastChange") or {}).get("token") if self.bundle else None,
                  "service": self.focus.service,
                   "editorServer": self.editor_server,
                   "editorAttachments": 1,
                  "originalURL": self.original_url, "development": self.allow_incomplete,
                  "semanticCanvases": self.project.semantic_canvases,
                  "browserCompilerEnabled": False,
                  "graphics": self.graphics, "canvases": self.canvases, "decorations": self.decorations}
            if getattr(self, "changed_sections", None) is not None:
                result["changedSections"] = self.changed_sections
            packages = self.project.packages
        result["viewer"] = self.viewer_capabilities(packages)
        return result

    def flow_payload(self, requested_revision=None):
        with self.lock, self._flow_lock:
            if self.bundle is None:
                return None
            if requested_revision is not None and requested_revision != self.revision:
                raise RevisionChanged("Document revision changed; refresh state")
            # Flow is read-only metadata for the last accepted document, which
            # remains readable while a replacement is compiling. The resolver
            # excludes source spans whose hash differs from the bytes it reads,
            # retaining accepted labels/outline when saved sources are stale.
            snapshot = AcceptedSnapshot(self.revision, self.bundle,
                                        frozenset(self.accepted_dependencies),
                                        self.source_stamp, self.accepted_inputs)
            self.flow.refresh()
            if self.flow.token is None:
                self._flow_cache = None
                return None
            status = self.report.get("sourceMapStatus")
            key = (snapshot.revision, status, self.flow.token)
            allow_source_ranges = True
            try:
                current = snapshot.current(self)
            except OSError:
                current = allow_source_ranges = False
            if current and self._flow_cache is not None and self._flow_cache[0] == key:
                return self._flow_cache[1:]
            self._flow_cache = None
            payload, cacheable = resolve_flow_map(
                self.project, snapshot.dependencies, snapshot.bundle,
                self.flow.data, flow_token=self.flow.token, source_map_status=status,
                allow_source_ranges=allow_source_ranges)
            if current and cacheable:
                try:
                    current = snapshot.current(self)
                except OSError:
                    # Inputs became unverifiable during projection. Return only
                    # accepted labels/outline, without re-reading source files.
                    current = False
                    payload, cacheable = resolve_flow_map(
                        self.project, snapshot.dependencies, snapshot.bundle,
                        self.flow.data, flow_token=self.flow.token, source_map_status=status,
                        allow_source_ranges=False)
            # JSON permits escaped lone surrogates; preserve them as escapes
            # rather than failing UTF-8 encoding of otherwise valid flow input.
            data = json.dumps(payload, ensure_ascii=True).encode("utf-8")
            compressed = gzip.compress(data, compresslevel=6, mtime=0)
            etag = 'W/"' + hashlib.sha256(data).hexdigest() + '"'
            if current and cacheable:
                self._flow_cache = (key, data, compressed, etag)
            return data, compressed, etag

    def paged_flow_payload(self, proof):
        """Serve the exact accepted project independently of HTML anchor fallbacks."""
        with self.lock:
            inputs = self.paged_inputs
            if self.closed or inputs is None or proof != inputs.proof or not self.report.get("contentGatePassed"):
                return None
            snapshot = AcceptedSnapshot.capture(self, self.revision)
            if snapshot is None:
                return None
        with self._flow_lock:
            self.flow.refresh()
            token, flow = self.flow.token, self.flow.data
        if token is None:
            return None
        data = paged_payload(inputs, token, flow)
        if data is None:
            return None
        # Validate the complete HTML inputs, including presentation packages,
        # after projection. Requests never read source bytes under either lock.
        try:
            if not snapshot.current(self, limits=HTML_INPUT_LIMITS):
                return None
        except (OSError, ValueError, RuntimeError):
            return None
        with self.lock, self._flow_lock:
            if (not self.closed and self.paged_inputs is inputs
                    and snapshot.matches_publication(self) and self.report.get("contentGatePassed")
                    and self.flow.current(token)):
                return data
        return None

    def viewer_capabilities(self, packages=None):
        return {"name": "Lagrangian Web Viewer",
                "crossProject": self.catalog_availability.check(packages if packages is not None else self.project.packages)}

    def render_graphics(self, revision, graphs):
        return self.renderer.render(revision, graphs, "graphics")

    def render_canvases(self, revision, canvases):
        return self.renderer.render(revision, canvases, "canvases")


    def close(self):
        with self.lock:
            self.closed = True
            self._staged_compile = None
            cancellation = self._cancel_source_map_recovery()
        self.wake_watch(fast=False)
        if cancellation is not None:
            cancellation.cancel()
        if self._paragraph_chat:
            self._paragraph_chat.close()
        if getattr(self, "_owned_compile_daemon", None) is not None:
            self._owned_compile_daemon.close()
        try:
            if self.source_history:
                self.source_history.close()
        finally:
            self.renderer.close()

    @property
    def paragraph_chat(self):
        # Ordinary reading never opens an OAuth profile or conversation store.
        from flow_reader.services.paragraph_chat import ParagraphChat
        with self.lock:
            if self._paragraph_chat is None:
                self._paragraph_chat = ParagraphChat(self, directory=self.chat_data, provider=self.chat_provider)
            return self._paragraph_chat

    def locate(self, revision, fragments):
        return self.selection.locate(revision, fragments)

    def highlight(self, revision, fragments, expected_editor=UNSPECIFIED_EDITOR,
                  editor_attachment=UNSPECIFIED_EDITOR):
        return self.selection.highlight(revision, fragments, expected_editor, editor_attachment)

    def highlight_intent(self, request):
        return self.selection.highlight_intent(request)

    def source(self, revision, fragments):
        return self.navigation.source(revision, fragments)

    def source_text(self, revision, fragments):
        return self.navigation.source_text(revision, fragments)

    def cursor(self, revision, path, line, column):
        return self.navigation.cursor(revision, path, line, column)

    def save_focus(self, revision, fragments, service, viewer_id):
        return self.selection.save_focus(revision, fragments, service, viewer_id)

    def read_focus(self):
        return self.selection.read_focus()

    def render_dynamic(self, revision, requests, kind):
        return self.renderer.render(revision, requests, kind)
