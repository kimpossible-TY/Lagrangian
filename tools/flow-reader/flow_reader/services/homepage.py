"""Read-only projection of configured ReaderManager inventory and observations."""
from concurrent.futures import ThreadPoolExecutor
import fcntl
import json
import os
from pathlib import Path
import threading
import re
import time
from urllib.parse import urlsplit

from flow_reader.services.home_shared import ROUTE_ID_RE, atomic_write_json


LOOPBACK_HOST = "127.0.0.1"
LEGACY_NAME_PREFIX = re.compile(r"^typst[- ]always[- ]preview\s*[·:\-–]\s*", re.IGNORECASE)
VALID_VIEWERS = frozenset({"html", "pdf"})
MAX_PROJECT_NAME_CHARS = 200


def sanitize_project_name(name):
    """Strip legacy typst-always-preview prefix for display without altering IDs."""
    if not isinstance(name, str):
        return "이름 없는 문서"
    stripped = name.strip()
    cleaned = LEGACY_NAME_PREFIX.sub("", stripped).strip()
    return (cleaned or stripped or "이름 없는 문서")[:MAX_PROJECT_NAME_CHARS]


def validate_project_name(name):
    if not isinstance(name, str):
        raise ValueError("Project name must be a string")
    cleaned = name.strip()
    if not cleaned or len(cleaned) > MAX_PROJECT_NAME_CHARS:
        raise ValueError("Project name must be 1-200 characters")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        raise ValueError("Project name must not contain control characters")
    return cleaned


def validate_default_viewer(viewer):
    if viewer not in VALID_VIEWERS:
        raise ValueError("defaultViewer must be 'html' or 'pdf'")
    return viewer


def _load_project_prefs(data_dir):
    if not data_dir:
        return {}
    path = Path(data_dir) / "project-prefs.json"
    if not path.is_file():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict) or raw.get("schemaVersion") != 1:
            return {}
        projects = raw.get("projects")
        return projects if isinstance(projects, dict) else {}
    except (OSError, ValueError, TypeError):
        return {}


def _save_project_prefs(data_dir, projects):
    if not data_dir:
        return
    path = Path(data_dir) / "project-prefs.json"
    atomic_write_json(path, {"schemaVersion": 1, "projects": projects})


def _sync_parent_profile(data_dir, project_id, *, name=None, default_viewer=None):
    """Best-effort atomic sync to sibling profiles.json; returns True only on actual write."""
    if not data_dir:
        return False
    profiles_path = Path(data_dir).parent / "profiles.json"
    if not profiles_path.is_file():
        return False
    try:
        lock_path = profiles_path.with_name(".profiles.lock")
        flags = os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW
        with os.fdopen(os.open(lock_path, flags, 0o600), "r+b") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            data = json.loads(profiles_path.read_text(encoding="utf-8"))
            if not isinstance(data, dict) or data.get("schemaVersion") != 1 or not isinstance(data.get("profiles"), list):
                return False
            for profile in data["profiles"]:
                if isinstance(profile, dict) and profile.get("id") == project_id:
                    if name is not None:
                        profile["name"] = name
                    if default_viewer is not None:
                        profile["defaultViewer"] = default_viewer
                    if name is not None or default_viewer is not None:
                        atomic_write_json(profiles_path, data)
                        return True
                    break
            return False
    except (OSError, ValueError, TypeError):
        return False


def document_prefix(identifier):
    """Stable configured Reader IDs, never titles or filesystem paths."""
    if not isinstance(identifier, str) or not ROUTE_ID_RE.fullmatch(identifier):
        raise ValueError("Invalid Reader route ID")
    return f"/d/{identifier}/"

def preview_prefix(identifier):
    return document_prefix(identifier).replace("/d/", "/p/", 1)


def reader_url(value):
    """Accept configured origins only; never paths, credentials or redirects."""
    try:
        parsed = urlsplit(value)
        if (not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment
                or parsed.path not in {"", "/"} or not parsed.port and parsed.netloc.endswith(":")):
            return None
        if parsed.scheme != "https" and not (parsed.scheme == "http" and
                                              parsed.hostname == LOOPBACK_HOST):
            return None
        if any(c.isspace() or ord(c) < 32 for c in value) or "\\" in value:
            return None
        return parsed._replace(path="/", query="", fragment="").geturl()
    except (ValueError, TypeError, AttributeError):
        return None


def public_reader_url(value):
    url = reader_url(value)
    parsed = urlsplit(url or "")
    return url if parsed.scheme == "https" and parsed.hostname not in {"localhost", LOOPBACK_HOST, "::1"} else None


class HomeInventory:
    """One bounded background observation; reading never invokes manager.control."""
    def __init__(self, manager, *, clock=time.time, interval=30, loaded=None, preview_origins=None):
        self.manager, self.clock, self.interval = manager, clock, interval
        self.loaded = loaded
        self.preview_origins = preview_origins
        self.lock = threading.RLock()
        self.documents, self.profiles, self.observations = [], {}, {}
        self._prefs = {}
        self._metadata_generation = 0
        self.error, self.checked, self.started = None, None, None
        self.refreshing, self.closed = False, False
        self.pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="home-status")

    def _data_dir(self):
        data = getattr(self.manager, "data", None)
        return Path(data) if isinstance(data, (str, Path)) else None

    def _current_prefs(self):
        disk = _load_project_prefs(self._data_dir())
        with self.lock:
            merged = {k: dict(v) for k, v in disk.items() if isinstance(v, dict)}
            for k, v in self._prefs.items():
                merged.setdefault(k, {}).update(v)
            return merged

    def refresh(self):
        with self.lock:
            if self.closed or self.refreshing or (self.started is not None and
                                                    self.clock() - self.started < self.interval):
                return
            self.refreshing, self.started = True, self.clock()
        threading.Thread(target=self.observe, daemon=True, name="home-inventory").start()

    def observe(self):
        try:
            with self.lock:
                metadata_generation = self._metadata_generation
            canonical = self.manager.parent_profiles()
            parents, profiles = (self.loaded[:2] if self.loaded is not None else
                                 (canonical, self.manager.profiles()))
            if max(len(parents), len(profiles), len(canonical)) > 128:
                raise ValueError("Inventory limit")
            metadata_by_id = {profile["id"]: profile for profile in canonical}
            prefs = self._current_prefs()
            children = {}
            for profile in profiles:
                children.setdefault(profile["parentID"], []).append(profile)
            documents, probes = [], {}
            for parent in parents:
                variants = [{"kind": "paged", "public": public_reader_url(parent.get("publicURL", "")),
                             "local": reader_url(f"http://{LOOPBACK_HOST}:{parent['port']}/")}]
                if self.preview_origins is not None:
                    public = public_reader_url(self.preview_origins[0])
                    local = reader_url(self.preview_origins[1])
                    prefix = preview_prefix(parent["id"]).lstrip("/")
                    variants[0] = {"kind": "paged", "public": public + prefix if public else None,
                                   "local": local + prefix if local else None}
                parent_children = children.get(parent["id"], [])
                for profile in parent_children:
                    if self.loaded is not None:
                        prefix = document_prefix(profile["id"])
                        public = public_reader_url(profile.get("publicURL", ""))
                        local = reader_url(f"http://{LOOPBACK_HOST}:{profile['port']}/")
                        if self.preview_origins is None:
                            variants[0] = {"kind": "paged", "public": public + prefix.lstrip("/") + "paged/" if public else None,
                                           "local": local + prefix.lstrip("/") + "paged/"}
                        variants.append({"kind": "html", "public": public + prefix.lstrip("/") if public else None,
                                         "local": local + prefix.lstrip("/")})
                        probes[profile["id"]] = profile
                        continue
                    variants.append({"kind": "html", "public": public_reader_url(profile.get("publicURL", "")),
                                     "local": reader_url(f"http://{LOOPBACK_HOST}:{profile['port']}/")})
                    probes[profile["id"]] = profile
                pref = prefs.get(parent["id"], {})
                metadata = metadata_by_id.get(parent["id"], parent)
                canonical_name = sanitize_project_name(metadata.get("name"))
                pref_name = pref.get("name") if isinstance(pref.get("name"), str) else None
                base_name = pref.get("baseName") if isinstance(pref.get("baseName"), str) else None
                if pref_name is not None:
                    sanitized_pref = sanitize_project_name(pref_name)
                    if base_name is not None and canonical_name != sanitize_project_name(base_name) and canonical_name != sanitized_pref:
                        # Canonical profile was edited externally after project-prefs.json was written.
                        name = canonical_name
                    else:
                        name = sanitized_pref
                else:
                    name = canonical_name

                canonical_viewer = metadata.get("defaultViewer")
                pref_viewer = pref.get("defaultViewer")
                base_viewer = pref.get("baseDefaultViewer")
                if pref_viewer in VALID_VIEWERS:
                    if (canonical_viewer in VALID_VIEWERS
                            and canonical_viewer != base_viewer and canonical_viewer != pref_viewer):
                        viewer = canonical_viewer
                    else:
                        viewer = pref_viewer
                else:
                    viewer = canonical_viewer
                    if viewer not in VALID_VIEWERS:
                        viewer = next((p.get("defaultViewer") for p in parent_children
                                       if p.get("defaultViewer") in VALID_VIEWERS), None)
                default_viewer = viewer if viewer in VALID_VIEWERS else "html"
                documents.append({"id": parent["id"], "name": name,
                                  "canonicalName": canonical_name,
                                  "canonicalViewer": canonical_viewer if canonical_viewer in VALID_VIEWERS else None,
                                  "defaultViewer": default_viewer,
                                  "projectRefKey": parent.get("projectRefKey"),
                                  "variants": variants,
                                  "services": [p["id"] for p in parent_children]})
            with self.lock:
                if metadata_generation != self._metadata_generation:
                    return
                self.documents, self.profiles = documents, probes
                self.error, self.checked = None, self.clock()
            futures = [self.pool.submit(self.probe, key, profile) for key, profile in probes.items()]
            for future in futures:
                future.result()
        except Exception:
            # Configuration/errors can contain private paths. Never relay them.
            with self.lock:
                self.error = "문서 설정을 읽지 못했습니다. 이 Mac의 Reader 설정을 확인하세요."
        finally:
            with self.lock:
                self.refreshing = False

    def update_project(self, project_id, *, name=None, default_viewer=None):
        """Atomically persist project display name / defaultViewer without restarting services."""
        if not isinstance(project_id, str) or not ROUTE_ID_RE.fullmatch(project_id):
            raise ValueError("Invalid project ID")
        if name is None and default_viewer is None:
            raise ValueError("Expected name or defaultViewer")
        cleaned_name = sanitize_project_name(validate_project_name(name)) if name is not None else None
        cleaned_viewer = validate_default_viewer(default_viewer) if default_viewer is not None else None
        # Never call observe() while holding self.lock: probe() workers acquire self.lock.
        with self.lock:
            needs_observe = not self.documents and self.checked is None
        if needs_observe:
            self.observe()
        with self.lock:
            target = next((doc for doc in self.documents if doc["id"] == project_id), None)
            if target is None:
                raise KeyError(f"Unknown project: {project_id}")
            data_dir = self._data_dir()
            persisted = _load_project_prefs(data_dir)
            entry = dict(persisted.get(project_id, {})) if isinstance(persisted.get(project_id), dict) else {}
            synced_profiles = _sync_parent_profile(
                data_dir, project_id, name=cleaned_name, default_viewer=cleaned_viewer
            ) if data_dir is not None else False
            if cleaned_name is not None:
                entry["name"] = cleaned_name
                entry["baseName"] = cleaned_name if synced_profiles else target.get("canonicalName", target["name"])
            if cleaned_viewer is not None:
                entry["defaultViewer"] = cleaned_viewer
                entry["baseDefaultViewer"] = cleaned_viewer if synced_profiles else target.get("canonicalViewer")
            persisted[project_id] = entry
            if data_dir is not None:
                _save_project_prefs(data_dir, persisted)
            self._prefs[project_id] = dict(entry)
            self._metadata_generation += 1
            if cleaned_name is not None:
                target["name"] = cleaned_name
                if synced_profiles:
                    target["canonicalName"] = cleaned_name
                if self.loaded is not None:
                    for parent in self.loaded[0]:
                        if parent.get("id") == project_id:
                            parent["name"] = cleaned_name
            if cleaned_viewer is not None:
                target["defaultViewer"] = cleaned_viewer
                if synced_profiles:
                    target["canonicalViewer"] = cleaned_viewer
                if self.loaded is not None:
                    for parent in self.loaded[0]:
                        if parent.get("id") == project_id:
                            parent["defaultViewer"] = cleaned_viewer
            return {"id": target["id"], "name": target["name"], "defaultViewer": target["defaultViewer"]}

    def probe(self, key, profile):
        try:
            if self.loaded is not None:
                response = self.loaded[2][key].public()
                state = "compiling" if response.get("compiling") else "ready" if response.get("revision") else "unavailable"
            elif self.manager.job_pid(profile, timeout=.75) is None:
                state = "stopped"
            else:
                response = self.manager.request(f"http://{LOOPBACK_HOST}:{profile['port']}/", "api/state", timeout=.75)
                if not isinstance(response, dict):
                    raise ValueError("Invalid status")
                state = "ready" if response.get("revision") else "unavailable"
                if response.get("compiling"):
                    state = "compiling"
            observation = {"state": state, "checkedAt": self.clock()}
        except Exception:
            with self.lock:
                old = self.observations.get(key)
            observation = {**old, "state": "stale"} if old else {"state": "unknown", "checkedAt": None}
        with self.lock:
            self.observations[key] = observation

    def snapshot(self, *, local=False):
        self.refresh()
        with self.lock:
            documents = []
            for document in self.documents:
                variants = [{"kind": v["kind"], "url": v["public"] or (v["local"] if local else None)}
                            for v in document["variants"]]
                observations = [self.observations.get(key, {"state": "unknown", "checkedAt": None})
                                for key in document["services"]]
                observation = next((o for o in observations if o["state"] == "ready"),
                                   observations[0] if observations else {"state": "unknown", "checkedAt": None})
                observation = dict(observation)
                if self.error or (observation["checkedAt"] is not None and
                                  self.clock() - observation["checkedAt"] > self.interval * 2):
                    observation["state"] = "stale"
                documents.append({"id": document["id"], "name": document["name"],
                                  "defaultViewer": document.get("defaultViewer", "html"),
                                  "variants": variants, **observation})
            return {"documents": documents, "error": self.error, "checkedAt": self.checked,
                    "loading": self.refreshing and self.checked is None,
                    "host": "reachable", "statusScope": "HTML Reader observations; paged readiness is unknown"}

    def close(self):
        with self.lock:
            self.closed = True
        self.pool.shutdown(wait=False, cancel_futures=True)
