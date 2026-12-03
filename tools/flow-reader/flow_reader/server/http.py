"""Reader HTTP protocol and explicit immutable asset delivery."""
import gzip
import hashlib
import inspect
import socket
import zlib
from functools import lru_cache
from http.server import BaseHTTPRequestHandler
import json
import time
from urllib.parse import parse_qs, urlsplit, unquote
from flow_reader.resources import READER_ROOT as HERE
from flow_reader.compiler.pool import checked_known_digests
from flow_reader.errors import RevisionChanged
from flow_reader.services.editor_sync import UNSPECIFIED_EDITOR
from flow_reader.server.assets import reader_assets
from flow_reader.server.offline import snapshot_inventory, worker_script
from flow_reader.services.chat_auth import ChatProviderError
from flow_reader.services.cross_project_refs import CrossProjectPreviewService, preview_query


IMMUTABLE = "public, max-age=31536000, immutable"
COMPRESSIBLE_STATIC_SUFFIXES = frozenset({".js", ".css", ".html", ".webmanifest"})
EVENT_KEEPALIVE_SECONDS = 15.0
EVENT_LIFETIME_SECONDS = 55.0
EVENT_SHARED_CHECK_SECONDS = 0.25
MAX_COMPILER_RESULT = 90 * 1024 * 1024


def reject_get_body(handler):
    """GET and HEAD routes never consume bodies; require empty framing."""
    if handler.command in {"GET", "HEAD"} and (handler.headers.get_all("Transfer-Encoding")
            or handler.headers.get_all("Content-Length", []) not in ([], ["0"])):
        handler.send_error(400, f"{handler.command} request body is not supported")
        return True
    return False


def accepts_gzip(headers):
    """An explicit gzip refusal overrides a wildcard; malformed weights refuse."""
    weights = {}
    for item in ",".join(headers.get_all("Accept-Encoding", [])).split(","):
        parts = item.strip().lower().split(";")
        weight = 1.0
        for parameter in parts[1:]:
            if parameter.strip().startswith("q="):
                try:
                    weight = float(parameter.strip()[2:])
                except ValueError:
                    weight = 0.0
        weights[parts[0]] = weight if 0 < weight <= 1 else 0.0
    return weights.get("gzip", weights.get("*", 0)) > 0


@lru_cache(maxsize=32)
def _file_gzip(path, stamp, size):
    return gzip.compress(path.read_bytes(), mtime=0)


def file_gzip(path):
    stat = path.stat()
    return _file_gzip(path, stat.st_mtime_ns, stat.st_size)


def etag_matches(headers, etag):
    """Use RFC 9110 weak comparison for If-None-Match, including wildcard."""
    opaque = etag.strip().removeprefix("W/")
    return any(tag.strip() == "*" or tag.strip().removeprefix("W/") == opaque
               for tag in headers.get("If-None-Match", "").split(","))


def static_asset_payload(asset, headers, *, suffixes=COMPRESSIBLE_STATIC_SUFFIXES):
    """Return encoded static asset bytes and whether gzip Content-Encoding applies."""
    compressed = asset.suffix in suffixes and accepts_gzip(headers)
    return (file_gzip(asset) if compressed else asset.read_bytes()), compressed


def send_transport_headers(
    handler,
    *,
    content_type,
    content_length=None,
    cache="no-store",
    compressed=False,
    etag=None,
    extra_headers=(),
):
    """Write shared HTTP/1.1 framing, caching, compression, and security headers."""
    if handler.command == "POST" and not getattr(handler, "body_consumed", False):
        handler.close_connection = True
    if handler.close_connection:
        handler.send_header("Connection", "close")
    if etag:
        handler.send_header("ETag", etag)
    handler.send_header("Content-Type", content_type)
    if content_length is not None:
        handler.send_header("Content-Length", str(content_length))
    handler.send_header("Cache-Control", cache)
    handler.send_header("X-Content-Type-Options", "nosniff")
    handler.send_header("Vary", "Accept-Encoding")
    if compressed:
        handler.send_header("Content-Encoding", "gzip")
    for key, value in extra_headers:
        handler.send_header(key, value)
    handler.end_headers()


def tune_socket(connection):
    """Best-effort TCP latency/liveness, including non-TCP test transports."""
    for level, name, value in ((socket.IPPROTO_TCP, "TCP_NODELAY", 1),
                               (socket.SOL_SOCKET, "SO_KEEPALIVE", 1),
                               (socket.IPPROTO_TCP, "TCP_KEEPIDLE", 30),
                               (socket.IPPROTO_TCP, "TCP_KEEPALIVE", 30),
                               (socket.IPPROTO_TCP, "TCP_KEEPINTVL", 10),
                               (socket.IPPROTO_TCP, "TCP_KEEPCNT", 3)):
        try:
            connection.setsockopt(level, getattr(socket, name), value)
        except (OSError, AttributeError):
            pass


class RequestTooLarge(ValueError):
    pass


def read_json_body(stream, length, encoding, limit):
    """Bound both input reads and decompressor output, rejecting extra members."""
    if encoding != "gzip":
        data = stream.read(length)
        if len(data) != length:
            raise ValueError("Truncated request")
        return json.loads(data)
    inflater = zlib.decompressobj(16 + zlib.MAX_WBITS)
    data = bytearray()
    remaining = length
    read_chunk = getattr(stream, "read1", stream.read)
    try:
        while remaining:
            chunk = read_chunk(min(65536, remaining))
            if not chunk:
                raise ValueError("Truncated gzip")
            remaining -= len(chunk)
            data.extend(inflater.decompress(chunk, limit + 1 - len(data)))
            if len(data) > limit or inflater.unconsumed_tail:
                raise RequestTooLarge("Expanded request too large")
            if inflater.unused_data:
                raise ValueError("Trailing gzip data")
        if not inflater.eof:
            raise ValueError("Truncated gzip")
    except zlib.error as error:
        raise ValueError("Malformed gzip") from error
    return json.loads(data)


def handler_for(state, *, public_url=None, homepage_url=None, peer_lookup=None):
    public = urlsplit(public_url or "")
    if public_url and (public.scheme != "https" or not public.hostname or public.username
                       or public.password or public.path not in {"", "/"} or public.query or public.fragment):
        raise ValueError("Reader public URL must be an HTTPS origin")
    from flow_reader.services.homepage import reader_url
    if homepage_url and homepage_url != "/":
        homepage_url = reader_url(homepage_url)
        if not homepage_url:
            raise ValueError("Invalid Homepage origin")
    assets = reader_assets()
    vendor = HERE / "web/vendor/mathjax-4.1.3"
    vendor_files = json.loads((vendor / "manifest.json").read_text())["files"]
    vendor_routes = {"/vendor/mathjax-4.1.3/" + name: vendor / name for name in vendor_files}
    vendor_routes["/vendor/mathjax-4.1.3/manifest.json"] = vendor / "manifest.json"
    offline_worker = worker_script(assets, vendor_routes)
    offline_worker_compressed = gzip.compress(offline_worker, mtime=0)
    from flow_reader.server.native_reader import NativeReaderService
    native = NativeReaderService(state) if hasattr(state, "lock") else None
    import select
    from flow_reader.server.native_pages import NativePageService
    pages = NativePageService(state, native) if native is not None else None
    cross_project = (CrossProjectPreviewService(state, peer_lookup, allowed_origin=public_url)
                     if state is not None else None)
    native_posts = {"/api/native-action", "/api/native-chat", "/api/native-editor"}
    compiler_pool = getattr(state, "compiler_pool", None)
    compiler_assets = getattr(state, "compiler_assets", None)
    compiler_actions = {"/api/compiler/" + action for action in
                        ("register", "heartbeat", "poll", "release", "result", "diagnose")}
    chat_actions = {"/api/chat/" + action for action in
                    ("list", "open", "draft", "send", "cancel", "events", "auth")}

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def handle_one_request(self):
            self.native_input_binding = None
            self.preview_response_started = False
            self.body_consumed = False
            return super().handle_one_request()

        def send_error(self, code, message=None, explain=None):
            self.close_connection = True
            return self.respond((message or "Request failed").encode(), "text/plain", code)

        def allowed_host(self):
            hosts = {f"127.0.0.1:{self.server.server_port}", f"localhost:{self.server.server_port}"}
            if public_url:
                hosts.add(public.netloc)
            return len(self.headers.get_all("Host", [])) == 1 and self.headers.get("Host") in hosts

        def do_POST(self):
            if not self.allowed_host():
                return self.respond(b"Unrecognized reader host", "text/plain", 421)
            path = urlsplit(self.path).path
            if state is None and path.startswith("/api/"):
                return self.respond(b'{"error":"Document service unavailable"}', "application/json", 503)
            if path in native_posts and native is None:
                return self.respond(b"Native service unavailable", "text/plain", 503)
            if path in native_posts and not self.native_guard():
                return
            if path not in compiler_actions | chat_actions | native_posts | {"/api/graphics", "/api/locate", "/api/canvases", "/api/decorations",
                            "/api/highlight", "/api/source", "/api/source-text", "/api/cursor", "/api/focus", "/api/editor-attachment"}:
                return self.respond(b"Not found", "text/plain", 404)
            origin = self.headers.get("Origin")
            if origin and (urlsplit(origin).scheme not in {"http", "https"}
                           or urlsplit(origin).netloc != self.headers.get("Host")):
                return self.respond(b"Origin does not match the reader", "text/plain", 403)
            if path in chat_actions and not origin:
                return self.respond(b"Reader origin is required", "text/plain", 403)
            if path in compiler_actions and not compiler_pool:
                return self.respond(b"Browser compilation is disabled", "text/plain", 503)
            if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
                return self.respond(b"Expected application/json", "text/plain", 415)
            try:
                if len(self.headers.get_all("Content-Length", [])) != 1 or self.headers.get("Transfer-Encoding"):
                    raise ValueError("Invalid request framing")
                encodings = self.headers.get_all("Content-Encoding", [])
                encoding = encodings[0].strip().lower() if len(encodings) == 1 else ""
                if encodings and (len(encodings) != 1 or encoding != "gzip" or path != "/api/compiler/result"):
                    return self.respond(b"Unsupported content encoding", "text/plain", 415)
                length = int(self.headers.get("Content-Length", "0"))
                limit = MAX_COMPILER_RESULT if path == "/api/compiler/result" else 262144
                if not 0 < length <= limit:
                    return self.respond(b"Invalid request size", "text/plain", 413)
                request = read_json_body(self.rfile, length, encoding, limit)
                self.body_consumed = True
                if not isinstance(request, dict):
                    raise ValueError("Expected a JSON object")
                if path in native_posts:
                    if path == "/api/native-editor":
                        if (self.client_address[0] != "127.0.0.1" or self.headers.get("Host") not in
                                {f"127.0.0.1:{self.server.server_port}", f"localhost:{self.server.server_port}"}):
                            return self.respond(b'{"error":"Invalid editor scope"}', "application/json", 403)
                        result = native.editor(request, self.native_connected)
                    elif path == "/api/native-chat" and request.get("operation") == "events":
                        return self.native_events(request)
                    else:
                        result = native.action(request) if path == "/api/native-action" else native.chat(request)
                elif path in chat_actions:
                    chat = state.paragraph_chat
                    action = path.rsplit("/", 1)[-1]
                    if action == "auth":
                        chat.snapshot(request)
                        operation = request.get("operation", "status")
                        if operation == "models":
                            result = {"models": chat.provider.models()}
                        elif operation == "status":
                            status = chat.auth.status()
                            account_home = homepage_url
                            if account_home == "/":
                                scheme = "https" if self.headers["Host"] == public.netloc else "http"
                                account_home = scheme + "://" + self.headers["Host"] + "/"
                            result = {"hostOnly": True, "signedIn": status["signedIn"],
                                      "planEnabled": status["planEnabled"], "homepageURL": account_home,
                                      "notice": "Manage ChatGPT on the configured Homepage on this Mac."}
                        elif operation in {"login", "cancel", "logout"}:
                            return self.respond(b"Manage ChatGPT on the Homepage", "text/plain", 403)
                        else:
                            raise ValueError("Unknown account operation")
                    elif action == "events":
                        return self.chat_events(chat, request)
                    elif action == "list":
                        result = chat.list(request)
                    elif action == "open":
                        result = chat.open(request)
                    else:
                        result = chat.mutate(request, action)
                elif path in compiler_actions:
                    if path == "/api/compiler/register":
                        result = compiler_pool.register(request.get("engine"), request.get("name", "Browser"),
                                                        request.get("recovery"), request.get("diagnosticsVersion", 0))
                    else:
                        worker = request.get("worker")
                        if not isinstance(worker, str) or len(worker) > 128:
                            raise ValueError("Invalid worker identity")
                        if path == "/api/compiler/diagnose":
                            result = state.compiler_diagnostics.start(worker, request.get("mode"))
                        elif path == "/api/compiler/poll":
                            known = request.get("knownDigests")
                            if "knownDigests" in request:
                                if not isinstance(known, list):
                                    raise ValueError("Invalid known digests")
                                known = checked_known_digests(known)
                            try:
                                parameters = inspect.signature(compiler_pool.poll).parameters
                            except (TypeError, ValueError):
                                parameters = {}
                            parameter = parameters.get("known_digests")
                            supports_known = ((parameter is not None and parameter.kind != inspect.Parameter.POSITIONAL_ONLY)
                                              or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in parameters.values()))
                            result = {"task": (compiler_pool.poll(worker, known_digests=known)
                                               if "knownDigests" in request and supports_known else compiler_pool.poll(worker))}
                        elif path == "/api/compiler/heartbeat":
                            compiler_pool.heartbeat(worker, request.get("progress"))
                            result = {"ok": True}
                        elif path == "/api/compiler/release":
                            compiler_pool.release(worker, request.get("reason", "released"))
                            result = {"ok": True}
                        else:
                            job, lease = request.get("job"), request.get("lease")
                            if not all(isinstance(value, str) and len(value) <= 128 for value in (job, lease)):
                                raise ValueError("Invalid compiler lease")
                            result = compiler_pool.submit(worker, job, lease, request.get("result"))
                elif path == "/api/editor-attachment":
                    result = {"connected": state.editor_attachments.record(request.get("token")) is not None}
                elif path == "/api/focus":
                    try:
                        result = state.save_focus(request.get("revision"), request.get("fragments"),
                                                  request.get("service"), request.get("viewerID"))
                    except OSError:
                        return self.respond(b"Could not save reader focus", "text/plain", 503)
                elif path == "/api/highlight":
                    if "requestID" in request:
                        result = state.highlight_intent(request)
                    else:
                        result = state.highlight(request.get("revision"), request.get("fragments"),
                                                 expected_editor=request.get("editorServer", UNSPECIFIED_EDITOR),
                                                 editor_attachment=request.get("editorAttachment", UNSPECIFIED_EDITOR))
                elif path == "/api/source":
                    result = state.source(request.get("revision"), request.get("fragments"))
                elif path == "/api/source-text":
                    result = state.source_text(request.get("revision"), request.get("fragments"))
                elif path == "/api/cursor":
                    result = state.cursor(request.get("revision"), request.get("path"),
                                          request.get("line"), request.get("column"))
                elif path == "/api/locate":
                    result = state.locate(request.get("revision"), request.get("fragments"))
                elif path == "/api/decorations":
                    result = state.render_dynamic(request.get("revision"), request.get("decorations"), "decorations")
                elif path == "/api/canvases":
                    result = state.render_canvases(request.get("revision"), request.get("canvases"))
                else:
                    result = state.render_graphics(request.get("revision"), request.get("graphs"))
                self.respond(json.dumps(result).encode(), "application/json",
                             compress=path == "/api/compiler/poll")
            except RequestTooLarge:
                self.respond(b"Invalid request size", "text/plain", 413)
            except RevisionChanged as error:
                self.respond(json.dumps({"error": str(error)}).encode(), "application/json", 409)
            except ChatProviderError as error:
                self.respond(json.dumps({"error": str(error)}).encode(), "application/json", 503)
            except OSError:
                if path not in native_posts:
                    raise
                self.respond(b'{"error":"Native service unavailable"}', "application/json", 503)
            except (ValueError, TypeError, UnicodeError):
                self.respond(b'{"error": "Invalid reader request"}', "application/json", 400)

        def native_guard(self):
            url = urlsplit(self.path)
            origins = {"http://" + self.headers.get("Host", "")}
            if public_url and self.headers.get("Host") == public.netloc:
                origins = {public_url.rstrip("/")}
            if (url.scheme or url.netloc or url.fragment or unquote(url.path) != url.path
                    or (self.command == "POST" and (url.query or len(self.headers.get_all("Content-Length", [])) != 1
                                                    or self.headers.get("Transfer-Encoding")))
                    or len(self.path) > 4096 or len(self.headers.get_all("Origin", [])) != 1
                    or self.headers.get("Origin") not in origins
                    or any(k.lower() == "forwarded" or k.lower().startswith("x-forwarded-") for k in self.headers)):
                self.respond(b'{"error":"Invalid native scope"}', "application/json", 403)
                return False
            self.connection.settimeout(5)
            return True

        def native_connected(self):
            try:
                readable, _, _ = select.select([self.connection], [], [], 0)
                return not readable or self.connection.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT) != b""
            except BlockingIOError:
                return True
            except OSError:
                return False

        def event_headers(self):
            self.close_connection = True
            self.connection.settimeout(5)  # Bound a stalled subscriber, not the shared job.
            self.send_response(200)
            for key, value in (("Content-Type", "text/event-stream"), ("Cache-Control", "no-store"),
                               ("X-Content-Type-Options", "nosniff"), ("Referrer-Policy", "same-origin"),
                               ("X-Accel-Buffering", "no"), ("Connection", "close")):
                self.send_header(key, value)
            self.end_headers()

        def stale_event(self):
            try:
                self.wfile.write(b'event: stale\ndata: {}\n\n')
                self.wfile.flush()
            except OSError:
                pass

        def native_events(self, request):
            result = native.chat(request)  # Validate before stream headers.
            last, total = None, 0
            deadline = time.monotonic() + 25
            try:
                self.event_headers()
                while time.monotonic() < deadline:
                    encoded = json.dumps(result, ensure_ascii=False)
                    if encoded != last:
                        payload = ("data: " + encoded + "\n\n").encode()
                        total += len(payload)
                        if total > 16 * 1024 * 1024:
                            break
                        self.wfile.write(payload)
                        self.wfile.flush()
                        last = encoded
                    if not any(r["status"] == "streaming" for r in result["conversations"]):
                        break
                    time.sleep(.15)
                    result = native.chat(request)
            except RevisionChanged:
                self.stale_event()
            except (OSError, ValueError, TypeError):
                pass  # End this subscription; never write a second HTTP response.

        def chat_events(self, chat, request):
            result = chat.list(request)  # Validate before sending stream headers.
            last = None
            deadline = time.monotonic() + 25
            try:
                self.event_headers()
                while time.monotonic() < deadline:
                    encoded = json.dumps(result, ensure_ascii=False)
                    if encoded != last:
                        self.wfile.write(("data: " + encoded + "\n\n").encode())
                        self.wfile.flush()
                        last = encoded
                    if not any(r["status"] == "streaming" for r in result["conversations"]):
                        break
                    time.sleep(0.15)
                    result = chat.list(request)
            except RevisionChanged:
                self.stale_event()
            except OSError:
                pass  # The host run and durable history outlive a disconnected view.

        def state_events(self):
            if not hasattr(state, "wait_for_event"):
                return self.respond(b"State events unavailable", "text/plain", 503)
            deadline = time.monotonic() + EVENT_LIFETIME_SECONDS
            heartbeat = time.monotonic() + EVENT_KEEPALIVE_SECONDS
            last, version = None, -1
            try:
                self.event_headers()
                while True:
                    # Capture the version before public(): concurrent publication then
                    # makes wait_for_event return immediately rather than losing a wakeup.
                    with state.lock:
                        version = state.event_version
                        if state.closed:
                            return
                    encoded = json.dumps(state.public(), ensure_ascii=False)
                    now = time.monotonic()
                    if encoded != last:
                        self.wfile.write(("data: " + encoded + "\n\n").encode())
                        self.wfile.flush()
                        last = encoded
                        heartbeat = now + EVENT_KEEPALIVE_SECONDS
                    elif now >= heartbeat:
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
                        heartbeat = now + EVENT_KEEPALIVE_SECONDS
                    if now >= deadline:
                        self.wfile.write(b"event: rotate\ndata: {}\n\n")
                        self.wfile.flush()
                        return
                    state.wait_for_event(version, min(EVENT_SHARED_CHECK_SECONDS, deadline - now,
                                                      max(0, heartbeat - now)))
            except OSError:
                pass

        def do_GET(self):
            if reject_get_body(self):
                return
            if not self.allowed_host():
                return self.respond(b"Unrecognized reader host", "text/plain", 421)
            url = urlsplit(self.path)
            path = url.path.rstrip("/") or "/"
            if state is None and (path.startswith("/api/") or path in {"/health", "/document.html"}):
                return self.respond(b'{"error":"Document service unavailable"}', "application/json", 503)
            if path == "/api/cross-project/preview":
                try:
                    if url.scheme or url.netloc or "#" in self.path or url.path != path:
                        raise ValueError("Invalid cross-project route")
                    result = cross_project.preview(**preview_query(url.query))
                    return self.respond(json.dumps(result, ensure_ascii=False).encode(), "application/json")
                except (ValueError, UnicodeError):
                    return self.respond(b'{"error":"Invalid cross-project query"}', "application/json", 400)
            if path in {"/api/native-document", "/api/native-pages"} or path.startswith(("/api/native-assets/", "/api/native-pages/")):
                if native is None:
                    return self.respond(b"Native service unavailable", "text/plain", 503)
                if url.path != path:
                    return self.respond(b"Not found", "text/plain", 404)
                if not self.native_guard():
                    return
                try:
                    if path == "/api/native-pages":
                        return self.respond(pages.manifest(url.query, self.native_connected), "application/json")
                    if path.startswith("/api/native-pages/"):
                        return self.respond(pages.resource(url.query, path.removeprefix("/api/native-pages/")), "application/pdf")
                    if path.startswith("/api/native-assets/"):
                        asset = native.asset(url.query, path.removeprefix("/api/native-assets/"))
                        if asset is None:
                            return self.respond(b"Unknown native asset", "text/plain", 404)
                        return self.respond(asset[0], asset[1])
                    data, binding = native.document(url.query)
                    self.native_input_binding = binding
                    return self.respond(data, "application/json")
                except RevisionChanged:
                    return self.respond(b'{"error":"Native snapshot changed"}', "application/json", 409)
                except (ValueError, TypeError, KeyError, UnicodeError):
                    return self.respond(b'{"error":"Invalid native document request"}', "application/json", 400)
                except OSError:
                    return self.respond(b'{"error":"Native snapshot unavailable"}', "application/json", 503)
            if path == "/api/compiler/status":
                result = compiler_pool.status() if compiler_pool else {"workers": [], "history": []}
                return self.respond(json.dumps(result).encode(), "application/json")
            if path == "/api/compiler/config":
                config = compiler_assets.config() if compiler_assets else {"enabled": False}
                return self.respond(json.dumps(config).encode(), "application/json")
            if compiler_assets and path in compiler_assets.routes:
                payload, content_type, compressed, cache, etag = compiler_assets.response(path, url.query, self.headers)
                if cache != IMMUTABLE and etag_matches(self.headers, etag):
                    return self.respond(b"", content_type, 304, compressed=compressed, cache=cache, etag=etag)
                return self.respond(payload, content_type, compressed=compressed, cache=cache, etag=etag)
            if path == "/service-worker.js":
                return self.respond(offline_worker_compressed if accepts_gzip(self.headers) else offline_worker,
                                    "text/javascript; charset=utf-8", compressed=accepts_gzip(self.headers))
            if path == "/api/offline":
                inventory = snapshot_inventory(state)
                if inventory is None:
                    return self.respond(b"No accepted document is available", "text/plain", 503)
                return self.respond(json.dumps(inventory).encode(), "application/json")
            if path == "/api/events":
                return self.state_events()
            if path == "/api/state":
                return self.respond(json.dumps(state.public()).encode(), "application/json")
            if path == "/api/flow":
                revisions = parse_qs(url.query, keep_blank_values=True).get("revision", [])
                if len(revisions) > 1:
                    return self.respond(b'{"error":"Expected one revision"}', "application/json", 400)
                requested = revisions[0] if revisions else None
                try:
                    with state.lock:
                        if state.bundle is None:
                            return self.respond(b"No accepted document is available", "text/plain", 503)
                        payload = state.flow_payload(requested)
                except RevisionChanged:
                    return self.respond(b'{"error":"Document revision changed"}', "application/json", 409)
                if payload is None:
                    return self.respond(b'{"available": false}', "application/json", 404)
                data, compressed_data, etag = payload
                compressed = accepts_gzip(self.headers)
                cache = "no-cache" if revisions else "no-store"
                if revisions and etag_matches(self.headers, etag):
                    return self.respond(b"", "application/json", 304, compressed=compressed,
                                        cache=cache, etag=etag)
                return self.respond(compressed_data if compressed else data, "application/json",
                                    compressed=compressed, cache=cache, etag=etag)
            if path == "/api/focus":
                try:
                    return self.respond(json.dumps(state.read_focus(), ensure_ascii=False).encode(),
                                        "application/json")
                except (OSError, ValueError):
                    return self.respond(b"Focus record unavailable", "text/plain", 503)
            if path == "/health":
                return self.respond(json.dumps({"ready": state.revision is not None}).encode(),
                                    "application/json", 200 if state.revision else 503)
            if path == "/api/manifest" or path.startswith("/api/sections/"):
                if path == "/api/manifest" and hasattr(state, "refresh_shared_change"):
                    state.refresh_shared_change()
                with state.lock:
                    if not state.bundle:
                        return self.respond(b"No accepted document is available", "text/plain", 503)
                    query = parse_qs(url.query, keep_blank_values=True)
                    revisions = query.get("revision")
                    requested = revisions[0] if revisions else state.revision
                    if requested != state.revision or (revisions and len(revisions) != 1):
                        return self.respond(b"Document revision changed; refresh state", "text/plain", 409)
                    cache = IMMUTABLE if revisions else "no-store"
                    if path == "/api/manifest":
                        cache = "no-cache" if revisions else "no-store"
                        compressed = accepts_gzip(self.headers)
                        payload = state.manifest_compressed if compressed else state.manifest_json
                        etag = '"' + hashlib.sha256(payload).hexdigest() + '"'
                        if cache == "no-cache" and etag_matches(self.headers, etag):
                            return self.respond(b"", "application/json", 304, compressed=compressed, cache=cache, etag=etag)
                        return self.respond(payload, "application/json", compressed=compressed, cache=cache, etag=etag)
                    identifier = path.removeprefix("/api/sections/")
                    if identifier not in state.bundle.documents:
                        return self.respond(b"Unknown section", "text/plain", 404)
                    compressed = accepts_gzip(self.headers)
                    payload = (state.section_compressed if compressed else state.bundle.documents)[identifier]
                    return self.respond(payload, "text/html; charset=utf-8", compressed=compressed, cache=cache)
            if path.startswith("/api/assets/"):
                identifier = path.removeprefix("/api/assets/")
                with state.lock:
                    asset = next((assets[identifier] for assets in state.asset_snapshots.values()
                                  if identifier in assets), None)
                    if asset is not None:
                        content_type = {"svg": "image/svg+xml", "png": "image/png", "jpg": "image/jpeg",
                                        "webp": "image/webp", "gif": "image/gif"}[identifier.rsplit(".", 1)[-1]]
                        compressed = identifier.endswith(".svg") and accepts_gzip(self.headers)
                        if compressed:
                            asset = state.compressed_asset(identifier)
                        return self.respond(asset, content_type, compressed=compressed, cache=IMMUTABLE)
                return self.respond(b"Unknown asset", "text/plain", 404)
            if path == "/document.html":
                with state.lock:
                    requested = parse_qs(url.query).get("revision", [state.revision])[0]
                    if not state.document:
                        return self.respond(b"No accepted document is available", "text/plain", 503)
                    if requested != state.revision:
                        return self.respond(b"Document revision changed; refresh state", "text/plain", 409)
                    compressed = accepts_gzip(self.headers)
                    payload = state.compressed if compressed else state.document
                    return self.respond(payload, "text/html; charset=utf-8", compressed=compressed)
            if path in assets:
                asset, content_type = assets[path]
                payload, compressed = static_asset_payload(asset, self.headers)
                return self.respond(payload, content_type, compressed=compressed)
            if path in vendor_routes:
                asset = vendor_routes[path]
                content_type = {".js": "text/javascript; charset=utf-8", ".woff2": "font/woff2",
                                ".json": "application/json"}.get(asset.suffix, "text/plain; charset=utf-8")
                payload, compressed = static_asset_payload(asset, self.headers, suffixes=(".js",))
                return self.respond(payload, content_type, compressed=compressed, cache=IMMUTABLE)
            self.respond(b"Not found", "text/plain", 404)

        def respond(self, content, content_type, code=200, compressed=False, cache="no-store", *, compress=False, etag=None):
            if compress and code == 200 and accepts_gzip(self.headers):
                content, compressed = gzip.compress(content, mtime=0), True
            if code >= 400 or self.command == "POST":
                cache = "no-store"
            self.send_response(code)
            extra = [("Referrer-Policy", "same-origin")]
            if getattr(self, "native_input_binding", None):
                extra.append(("X-Native-Input-ID", self.native_input_binding))
            send_transport_headers(
                self,
                content_type=content_type,
                content_length=None if code == 304 else len(content),
                cache=cache,
                compressed=compressed,
                etag=etag,
                extra_headers=extra,
            )
            if self.command != "HEAD" and code != 304:
                self.wfile.write(content)

        def log_message(self, format, *args):
            if len(args) > 1 and str(args[1]) not in {"200", "304"}:
                super().log_message(format, *args)

    return Handler
