"""One-origin composition of existing Homepage and document HTTP handlers."""
from http.server import BaseHTTPRequestHandler
from pathlib import Path
import re
import unicodedata
from urllib.parse import unquote, urlsplit

from flow_reader.server.home import handler_for_home
from flow_reader.server.http import handler_for, reject_get_body
from flow_reader.services.homepage import document_prefix, preview_prefix, reader_url
from flow_reader.services.home_search import HomeSearchIndex
from flow_reader.services.home_graph import HomeGraphIndex


def peer_registry(documents, profiles=(), parents=()):
    """Freeze trusted mount aliases; duplicate matches fail closed.

    Swift owns matching: exact projectRefKey, then normalized root basename or
    profile name of profiles without a configured key. Catalog titles and IDs
    are not aliases. Reader profiles recover the native name from their parent.
    Only the returned closure sees roots; the wire receives mounted routes.
    """
    def normalized(value):
        value = unicodedata.normalize("NFC", value)
        return "-".join(filter(None, re.split(r"[\s_-]+", value.strip().lower())))
    configured = {p["id"]: p for p in profiles}
    parent_by_id = {p["id"]: p for p in parents}
    peers = []
    for identifier, state in documents.items():
        route = document_prefix(identifier)
        profile = configured.get(identifier, {})
        name = (parent_by_id.get(profile.get("parentID"), {}).get("name")
                 or profile.get("name") or "")
        project = getattr(state, "project", None)
        root_value = profile.get("root") or getattr(project, "root", None)
        root = Path(root_value).name if root_value else ""
        peers.append((identifier, profile.get("projectRefKey"),
                      {normalized(root), normalized(name)}, state, route))

    def lookup(key, title):
        normalized_key = normalized(key)
        if not normalized_key:
            return None
        matches = [p for p in peers if p[1] and
                   unicodedata.normalize("NFC", p[1]) == unicodedata.normalize("NFC", key)]
        if not matches:
            matches = [p for p in peers if not p[1] and normalized_key in p[2]]
        return (matches[0][3], matches[0][4]) if len(matches) == 1 else None
    return lookup


def redirect(handler, destination):
    if handler.command == "POST":
        handler.close_connection = True
    handler.send_response(307)
    if handler.command == "POST":
        handler.send_header("Connection", "close")
    handler.send_header("Location", destination)
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Content-Length", "0")
    handler.end_headers()


def handler_for_reader(documents, inventory, account, *, capability, ingress="admin", public_origin=None,
                       previews=None, preview_parents=None, peer_lookup=None,
                       search_index=None, graph_index=None):
    """Documents map stable manager IDs to ReaderStates, never filesystem paths."""
    search = search_index if search_index is not None else HomeSearchIndex(inventory, documents)
    graph = graph_index if graph_index is not None else HomeGraphIndex(inventory, documents)
    home = handler_for_home(inventory, account, capability=capability,
                            ingress=ingress, public_origin=public_origin,
                            search_index=search, graph_index=graph)
    if peer_lookup is None:
        loaded = getattr(inventory, "loaded", None)
        peer_lookup = peer_registry(documents, loaded[1] if loaded else (), loaded[0] if loaded else ())
    handlers = {document_prefix(key): handler_for(state, public_url=public_origin, homepage_url="/",
                                               peer_lookup=peer_lookup)
                for key, state in documents.items()}
    paged = {document_prefix(key): reader_url(state.original_url) for key, state in documents.items()}
    for key, parent in (preview_parents or {}).items():
        if previews is not None and parent in previews.ports:
            paged[document_prefix(key)] = preview_prefix(parent)

    class Handler(home):
        def dispatch(self, method):
            if reject_get_body(self):
                return
            if not self.trusted():
                return self.respond({"error": "Unrecognized host"}, 421)
            url = urlsplit(self.path)
            path = url.path
            decoded = unquote(path)
            if (url.scheme or url.netloc or "\\" in decoded or
                    any(part in {".", ".."} for part in decoded.split("/"))):
                return self.respond({"error": "Invalid route"}, 404)
            if path.startswith("/p/"):
                identifier = path.split("/", 3)[2]
                if previews is None or identifier not in previews.ports:
                    return self.send_error(404, "Unknown preview")
                prefix = preview_prefix(identifier)
                if path == prefix[:-1]:
                    if method not in {"GET", "HEAD"} or self.headers.get("Upgrade"):
                        return self.respond({"error": "Trailing slash required"}, 404)
                    return redirect(self, prefix + ("?" + url.query if url.query else ""))
                local = path[len(prefix) - 1:] + ("?" + url.query if url.query else "")
                return previews.serve(self, identifier, local)
            if method == "HEAD":
                return self.send_error(405)
            if path.startswith("/d/"):
                for prefix, document_handler in handlers.items():
                    if path == prefix[:-1]:
                        if method != "GET":
                            return self.respond({"error": "Trailing slash required"}, 404)
                        return redirect(self, prefix + ("?" + url.query if url.query else ""))
                    if not path.startswith(prefix):
                        continue
                    local = path[len(prefix) - 1:]
                    if local == "/paged/" and method == "GET" and paged[prefix]:
                        return redirect(self, paged[prefix] + ("?" + url.query if url.query and paged[prefix].startswith("/p/") else ""))
                    if unquote(local).startswith("/api/home/"):
                        return self.respond({"error": "Not found"}, 404)
                    # Reuse the handler without constructing another socket reader or
                    # parsing the request twice. Its response writes to this connection.
                    child = document_handler.__new__(document_handler)
                    child.__dict__ = dict(self.__dict__)
                    child._headers_buffer = []
                    child.path = (local + ("?" + url.query if url.query else "")
                                  + ("#" + url.fragment if "#" in self.path else ""))
                    try:
                        return getattr(child, "do_" + method)()
                    finally:
                        self.close_connection = child.close_connection
                return self.respond({"error": "Unknown document"}, 404)
            return getattr(super(), "do_" + method)()

        def do_GET(self):
            return self.dispatch("GET")

        def do_POST(self):
            return self.dispatch("POST")

        def do_HEAD(self):
            return self.dispatch("HEAD")

    return Handler


# An old root worker must retire when it next checks for an update. Cache keys
# include its exact scope; leave every other document's cache intact.
RETIRE_WORKER = b'''self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil((async () => {
  const prefix = `flow-offline-v1:${self.registration.scope}:`;
  for (const key of await caches.keys()) if (key.startsWith(prefix)) await caches.delete(key);
  await self.registration.unregister();
})()));
'''


def handler_for_legacy(identifier, destination, *, public_origin=None):
    """Redirect-only compatibility ingress. It never delegates to Homepage."""
    origin = reader_url(destination)
    public = reader_url(public_origin) if public_origin else None
    if not origin or (public_origin and not public):
        raise ValueError("Invalid compatibility origin")
    prefix = document_prefix(identifier)

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def send_error(self, code, message=None, explain=None):
            self.close_connection = True
            return self.reply((message or "Request failed").encode(), code)

        def dispatch(self):
            if reject_get_body(self):
                return
            hosts = {f"127.0.0.1:{self.server.server_port}", f"localhost:{self.server.server_port}"}
            if public:
                hosts.add(urlsplit(public).netloc)
            if len(self.headers.get_all("Host", [])) != 1 or self.headers["Host"] not in hosts:
                return self.reply(b"Unrecognized host", 421)
            url = urlsplit(self.path)
            decoded = unquote(url.path)
            if (url.scheme or url.netloc or "\\" in decoded or
                    any(part in {".", ".."} for part in decoded.split("/"))):
                return self.reply(b"Invalid route", 404)
            if decoded.startswith("/api/home/"):
                return self.reply(b"No administration on compatibility ingress", 403)
            if url.path == "/service-worker.js" and self.command == "GET":
                return self.reply(RETIRE_WORKER, 200, "text/javascript")
            return redirect(self, origin + prefix.lstrip("/") + url.path.lstrip("/")
                            + ("?" + url.query if url.query else ""))

        def reply(self, body, status, mime="text/plain"):
            if self.command == "POST":
                self.close_connection = True
            self.send_response(status)
            if self.close_connection:
                self.send_header("Connection", "close")
            self.send_header("Content-Type", mime)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        do_GET = dispatch
        do_POST = dispatch

        def log_message(self, *_args):
            pass

    return Handler
