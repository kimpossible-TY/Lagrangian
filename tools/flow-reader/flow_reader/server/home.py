"""Homepage HTTP handlers and the shared account-owner lease."""
import fcntl
import os
import hmac
from http.cookies import SimpleCookie, CookieError
from http.server import BaseHTTPRequestHandler
import json
from pathlib import Path
import re
from urllib.parse import parse_qs, urlsplit

from flow_reader.resources import READER_ROOT
from flow_reader.server.assets import CONTENT_TYPES
from flow_reader.server.http import reject_get_body, send_transport_headers, static_asset_payload
from flow_reader.services.homepage import LOOPBACK_HOST, reader_url
from flow_reader.services.chat_auth import ChatProviderError
from flow_reader.services.home_account import OAUTH_OPERATIONS
from flow_reader.services.home_search import DEFAULT_LIMIT, HomeSearchIndex
from flow_reader.services.home_graph import HomeGraphIndex
from flow_reader.services.home_shared import ROUTE_ID_RE
from flow_reader.services.chat_storage import private_file


def claim_host(directory):
    """Only one host may own pending OAuth for a shared registration directory."""
    lease = os.fdopen(private_file(directory / "home-owner.lock"), "a+b")
    try:
        fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BaseException:
        lease.close()
        raise
    return lease


def home_assets():
    web = READER_ROOT / "web"
    manifest = json.loads((web / "home-assets.json").read_text())
    result = {}
    for name, value in manifest.items():
        path = (web / value).resolve()
        if (name.startswith("/") or ".." in Path(name).parts or "?" in name or "#" in name
                or not path.is_relative_to(web.resolve()) or path.suffix not in CONTENT_TYPES or not path.is_file()):
            raise ValueError("Invalid Homepage asset")
        result["/" + name] = path
    result["/"] = result["/index.html"]
    return result


PROJECT_ROUTE_PATTERN = re.compile(rf"/api/home/projects/({ROUTE_ID_RE.pattern})")


def handler_for_home(inventory, account, *, ingress="admin", public_origin=None, capability="",
                     search_index=None, graph_index=None):
    if ingress not in {"admin", "proxy"}:
        raise ValueError("Unknown ingress")
    if ingress == "proxy" and (not public_origin or not reader_url(public_origin)
                                or urlsplit(public_origin).scheme != "https"):
        raise ValueError("Proxy requires an exact HTTPS origin")
    assets = home_assets()
    cookie_name = "ReaderHomeAdmin" if ingress == "admin" else "__Secure-ReaderHomeView"
    search = search_index if search_index is not None else HomeSearchIndex(inventory)
    graph = graph_index if graph_index is not None else HomeGraphIndex(inventory)

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def handle_one_request(self):
            self.native_input_binding = None
            self.preview_response_started = False
            self.body_consumed = False
            return super().handle_one_request()

        def send_error(self, code, message=None, explain=None):
            self.close_connection = True
            return self.respond((message or "Request failed").encode(), code, mime="text/plain")

        def origin(self):
            return (f"http://{LOOPBACK_HOST}:{self.server.server_port}" if ingress == "admin"
                    else public_origin.rstrip("/"))

        def trusted(self):
            return (len(self.headers.get_all("Host", [])) == 1
                    and self.headers["Host"] == urlsplit(self.origin()).netloc)

        def eligible(self):
            forwarded = any(name.lower() == "forwarded" or name.lower().startswith(
                ("x-forwarded-", "tailscale-")) for name in self.headers)
            return ingress == "admin" and self.client_address[0] == LOOPBACK_HOST and not forwarded

        def capability_valid(self):
            supplied = self.headers.get("X-Reader-Host-Capability", "")
            return (self.eligible() and bool(capability)
                    and len(self.headers.get_all("X-Reader-Host-Capability", [])) == 1
                    and hmac.compare_digest(supplied.encode(), capability.encode()))

        def handle_cookie(self):
            if len(self.headers.get_all("Cookie", [])) > 1:
                return ""
            try:
                raw = self.headers.get("Cookie", "")
                if sum(part.strip().startswith(cookie_name + "=") for part in raw.split(";")) > 1:
                    return ""
                cookie = SimpleCookie(raw)
                return cookie[cookie_name].value if cookie_name in cookie else ""
            except CookieError:
                return ""

        def cookie(self, handle):
            return (f"{cookie_name}={handle}; Path=/api/home/; HttpOnly; SameSite=Strict"
                    + ("; Secure" if ingress == "proxy" else "")
                    + ("; Max-Age=0" if not handle else ""))

        def respond(self, body, status=200, *, mime="application/json; charset=utf-8", cookie=None, compressed=False):
            if not isinstance(body, bytes):
                body = json.dumps(body, ensure_ascii=False).encode()
            self.send_response(status)
            extra = [
                ("Referrer-Policy", "no-referrer"),
                ("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"),
            ]
            if cookie is not None:
                extra.append(("Set-Cookie", self.cookie(cookie)))
            send_transport_headers(
                self,
                content_type=mime,
                content_length=len(body),
                cache="no-store",
                compressed=compressed,
                extra_headers=extra,
            )
            if self.command != "HEAD":
                self.wfile.write(body)

        def do_GET(self):
            if reject_get_body(self):
                return
            if not self.trusted():
                return self.respond({"error": "Unrecognized host"}, 421)
            parsed = urlsplit(self.path)
            path = parsed.path
            # No host callback, document shell, worker or offline fallback.
            # Graph and list navigation preserve the page query across reloads.
            if path in {"/", "/index.html", "/graph"} or (path in assets and not parsed.query):
                asset = assets["/index.html"] if path == "/graph" else assets[path]
                payload, compressed = static_asset_payload(asset, self.headers)
                return self.respond(payload, mime=CONTENT_TYPES[asset.suffix], compressed=compressed)
            try:
                if path in {"/api/home/documents", "/api/home/status"}:
                    local = self.eligible()
                    return self.respond({**inventory.snapshot(local=local), "projectSettingsEditable": local})
                if path == "/api/home/search":
                    params = parse_qs(parsed.query, keep_blank_values=True, max_num_fields=8)
                    query = params.get("q", [""])[0]
                    scope = params.get("scope", ["all"])[0] or "all"
                    raw_limit = params.get("limit", [str(DEFAULT_LIMIT)])[0]
                    try:
                        limit = int(raw_limit) if raw_limit else DEFAULT_LIMIT
                    except ValueError:
                        return self.respond({"error": "Invalid search limit"}, 400)
                    try:
                        return self.respond(search.search(query, scope=scope, limit=limit, local=self.eligible()))
                    except ValueError:
                        return self.respond({"error": "Invalid search request"}, 400)
                if path == "/api/home/graph":
                    return self.respond(graph.graph(local=self.eligible()))
                if path == "/api/home/account":
                    return self.respond({**account.status(self.handle_cookie(), ingress, self.origin(),
                        eligible=self.capability_valid()), "eligible": self.eligible()})
                if path == "/api/home/models":
                    return self.respond(account.models())
            except (OSError, ValueError, ChatProviderError):
                return self.respond({"error": "연결 상태를 확인하지 못했습니다."}, 503)
            return self.respond({"error": "Not found"}, 404)

        def do_POST(self):
            if not self.trusted():
                return self.respond({"error": "Unrecognized host"}, 421)
            path = self.path
            project_match = PROJECT_ROUTE_PATTERN.fullmatch(path)
            if path not in {"/api/home/session", "/api/home/account"} and not project_match:
                return self.respond({"error": "Not found"}, 404)
            if len(self.headers.get_all("Origin", [])) != 1 or self.headers["Origin"] != self.origin():
                return self.respond({"error": "Exact same origin required"}, 403)
            if project_match and not self.eligible():
                self.close_connection = True
                return self.respond({"error": "이 Mac에서만 프로젝트 설정을 변경할 수 있습니다."}, 403)
            if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
                return self.respond({"error": "Expected JSON"}, 415)
            handle = self.handle_cookie()
            if project_match:
                try:
                    account.verify_project_settings(handle, self.headers.get("X-Reader-CSRF", ""), ingress, self.origin())
                except PermissionError:
                    self.close_connection = True
                    return self.respond({"error": "프로젝트 설정 세션이 만료되었습니다. 다시 시도하세요."}, 403)
            try:
                if len(self.headers.get_all("Content-Length", [])) != 1 or self.headers.get("Transfer-Encoding"):
                    raise ValueError("Invalid size")
                size = int(self.headers["Content-Length"])
                if not 0 < size <= 4096:
                    raise ValueError("Invalid size")
                body = self.rfile.read(size)
                if len(body) != size:
                    raise ValueError("Truncated request")
                self.body_consumed = True
                request = json.loads(body)
                if not isinstance(request, dict):
                    raise ValueError("Invalid object")
                if path == "/api/home/session":
                    purpose = request.get("purpose")
                    if purpose == "project-settings":
                        if not self.eligible():
                            return self.respond({"error": "이 Mac에서만 프로젝트 설정을 변경할 수 있습니다."}, 403)
                        handle, result = account.create(handle, ingress, self.origin(), project_settings=True)
                        return self.respond(result, cookie=handle)
                    supplied = self.headers.get("X-Reader-Host-Capability", "")
                    management = self.capability_valid()
                    if supplied and not management:
                        return self.respond({"error": "이 Mac의 현재 확인값이 필요합니다."}, 403)
                    oauth = purpose == "oauth"
                    if oauth and not self.eligible():
                        return self.respond({"error": "이 Mac에서만 로그인하거나 로그아웃할 수 있습니다."}, 403)
                    handle, result = account.create(handle, ingress, self.origin(), manage=management, oauth=oauth)
                    return self.respond(result, cookie=handle)
                if project_match:
                    if not request or set(request) - {"name", "defaultViewer"}:
                        raise ValueError("Invalid project settings request")
                    updated = inventory.update_project(
                        project_match.group(1),
                        name=request.get("name"),
                        default_viewer=request.get("defaultViewer"),
                    )
                    return self.respond(updated)
                operation = request.get("operation")
                oauth_only = operation in OAUTH_OPERATIONS and not (
                    operation == "login" and request.get("registration"))
                if not (self.eligible() if oauth_only else self.capability_valid()):
                    return self.respond({"error": "이 Mac에서만 계정을 관리할 수 있습니다."}, 403)
                handle, result = account.mutate(handle, self.headers.get("X-Reader-CSRF", ""), ingress,
                    self.origin(), operation, request.get("registration"))
                return self.respond(result, cookie=handle)
            except KeyError:
                return self.respond({"error": "Project not found"}, 404)
            except PermissionError:
                return self.respond({"error": "Mac 확인 세션이 만료되었습니다. 다시 확인하세요."}, 403, cookie="")
            except (ValueError, TypeError, UnicodeError):
                message = "Invalid project settings request" if project_match else "Invalid account request"
                return self.respond({"error": message}, 400)
            except (OSError, ChatProviderError):
                return self.respond({"error": "계정 작업을 완료하지 못했습니다. 연결을 확인하고 다시 시도하세요."}, 503)

        def log_message(self, *_args):
            pass

    return Handler


def main():
    """Compatibility entrypoint: Homepage is now part of the Reader runtime."""
    import sys
    from flow_reader.server.cli import main as reader_main
    reader_main(["--managed", *sys.argv[1:]])
