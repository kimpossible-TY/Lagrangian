"""Isolated Homepage security, inventory and installed-asset contracts."""
from concurrent.futures import ThreadPoolExecutor
import base64
import hashlib
from html.parser import HTMLParser
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
import re
import socket
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from flow_reader.services.homepage import LOOPBACK_HOST, HomeInventory, reader_url
from flow_reader.services.home_account import HomeAccount
from flow_reader.services.chat_auth import ChatAuth, ChatProviderError
from flow_reader.server.home import handler_for_home, home_assets, claim_host
from flow_reader.server.assets import reader_assets


class FakeAuth:
    def __init__(self, directory):
        self.path = directory / "fake-credentials.json"
        self.signed_in, self.pending, self.notice = False, False, ""
        self.calls = []
        self.registrations = []

    def status(self):
        return {"signedIn": self.signed_in, "planEnabled": self.signed_in,
                "active": "private-registration", "accounts": [{"id": "private-registration", "label": "private@example.invalid"}],
                "pending": self.pending, "notice": self.notice}

    def login(self, registration=None, *, open_browser=True):
        self.calls.append("login")
        self.registrations.append(registration)
        self.pending = True
        return {"authUrl": "https://auth.openai.com/authorize?state=fake-state"}

    def close(self):
        self.calls.append("cancel")
        self.pending = False

    def logout(self):
        self.calls.append("logout")
        self.pending = self.signed_in = False
        self.notice = "Signed out locally. Remote revocation was not confirmed."
        return {"notice": self.notice, "revocationConfirmed": False}


class FakeProvider:
    def __init__(self):
        self.calls = 0
        self.fail = False

    def models(self):
        self.calls += 1
        if self.fail:
            raise ChatProviderError("Sign in again")
        return [{"id": "fixture-model", "label": "Fixture model"}]


class FakeManager:
    def __init__(self):
        self.mode = "ready"
        self.reads = 0

    def parent_profiles(self):
        self.reads += 1
        if self.mode == "error":
            raise ValueError("/private/source/secret.typ")
        if self.mode == "empty":
            return []
        return [{"id": "p1", "name": "편미분방정식", "port": 25001, "root": "/private/source",
                 "publicURL": "https://paged.example"},
                {"id": "p2", "name": "기하와 역학", "port": 25002, "publicURL": "javascript:alert(1)"}]

    def profiles(self):
        if self.mode == "empty":
            return []
        return [{"id": "html1", "parentID": "p1", "port": 25003, "publicURL": "https://html.example"}]

    def job_pid(self, _profile, **_kwargs):
        return None if self.mode == "stopped" else 42

    def request(self, *_args, **_kwargs):
        if self.mode == "timeout":
            raise TimeoutError()
        return {"revision": "accepted" if self.mode != "unavailable" else None,
                "compiling": self.mode == "compiling"}


class HomeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="home-tests-")
        self.addCleanup(self.temp.cleanup)
        self.auth = FakeAuth(Path(self.temp.name))
        self.provider = FakeProvider()
        self.now = 1000
        self.account = HomeAccount(self.auth, self.provider, clock=lambda: self.now)
        self.inventory = HomeInventory(FakeManager(), interval=30)
        self.inventory.started = time.time()
        self.addCleanup(self.inventory.close)
        self.servers = {}
        for ingress in ("admin", "proxy"):
            server = ThreadingHTTPServer(("127.0.0.1", 0), handler_for_home(
                self.inventory, self.account, ingress=ingress, public_origin="https://home.example:8443", capability="host-proof"))
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            self.servers[ingress] = server
            self.addCleanup(lambda s=server, t=thread: (s.shutdown(), s.server_close(), t.join()))

    def request(self, method="GET", path="/api/home/account", *, ingress="admin", headers=None, body=None, connect_host="127.0.0.1"):
        server = self.servers[ingress]
        origin = f"http://127.0.0.1:{server.server_port}" if ingress == "admin" else "https://home.example:8443"
        fields = {"Host": origin.split("//")[1], "Origin": origin, "Content-Type": "application/json"}
        fields.update(headers or {})
        if fields.get("Origin") is None:
            fields.pop("Origin")
        connection = HTTPConnection(connect_host, server.server_port, timeout=3)
        connection.request(method, path, body=json.dumps(body or {}) if method == "POST" else None, headers=fields)
        response = connection.getresponse()
        payload, out = response.read(), dict(response.getheaders())
        connection.close()
        return response.status, payload, out

    def unlock(self, ingress="admin"):
        status, raw, headers = self.request("POST", "/api/home/session", ingress=ingress,
            headers={"X-Reader-Host-Capability": "host-proof"} if ingress == "admin" else {})
        self.assertEqual(status, 200)
        return headers["Set-Cookie"].split(";")[0], json.loads(raw)

    def oauth_session(self):
        status, raw, headers = self.request("POST", "/api/home/session", body={"purpose": "oauth"})
        self.assertEqual(status, 200)
        proof = json.loads(raw)
        self.assertFalse(proof["management"])
        self.assertEqual(len(proof["csrf"]), 43)
        return headers["Set-Cookie"].split(";")[0], proof

    def test_local_oauth_without_host_proof_never_grants_management(self):
        cookie, proof = self.oauth_session()
        headers = {"Cookie": cookie, "X-Reader-CSRF": proof["csrf"]}
        status, raw, response = self.request("POST", headers=headers, body={"operation": "login"})
        self.assertEqual(status, 200)
        result = json.loads(raw)
        self.assertTrue(result["authUrl"].startswith("https://auth.openai.com/"))
        self.assertFalse(result["management"])
        self.assertNotEqual(result["csrf"], proof["csrf"])
        self.assertNotIn(cookie.split("=")[1], self.account.sessions)
        cookie = response["Set-Cookie"].split(";")[0]
        headers = {"Cookie": cookie, "X-Reader-CSRF": result["csrf"]}
        for capability in ({}, {"X-Reader-Host-Capability": "host-proof"}):
            with self.subTest(capability=bool(capability)):
                status = json.loads(self.request(headers={"Cookie": cookie, **capability})[1])
                self.assertFalse(status["management"])
                self.assertNotIn("accounts", status)
                self.assertEqual(self.request("POST", headers={**headers, **capability},
                    body={"operation": "cancel"})[0], 403)
        self.assertEqual(self.auth.calls, ["login"])
        self.assertEqual(self.request("POST", headers=headers, body={"operation": "logout"})[0], 200)
        self.assertEqual(self.auth.calls, ["login", "logout"])
        self.assertFalse(self.account.sessions)

    def test_real_oauth_start_preserves_pkce_state_nonce_and_server_only_verifier(self):
        def discovery(url, *_args, **_kwargs):
            self.assertEqual(url, "https://auth.openai.com/.well-known/openid-configuration")
            return {"issuer": "https://auth.openai.com", **{name: "https://auth.openai.com/" + path
                for name, path in (("authorization_endpoint", "authorize"), ("token_endpoint", "token"),
                                   ("jwks_uri", "jwks"), ("revocation_endpoint", "revoke"))}}
        directory = Path(self.temp.name) / "real-auth"
        directory.mkdir(mode=0o700)
        opened = []
        # Same ChatAuth configuration as ReaderRuntime, with a spy replacing
        # the real system opener. Homepage must leave navigation to home.js.
        auth = ChatAuth(directory, request=discovery, open_browser=opened.append)
        self.addCleanup(auth.close)
        self.account.auth = auth
        cookie, proof = self.oauth_session()
        code, raw, _ = self.request("POST", headers={"Cookie": cookie, "X-Reader-CSRF": proof["csrf"]},
            body={"operation": "login"})
        self.assertEqual(code, 200)
        self.assertEqual(opened, [])
        url = urlsplit(json.loads(raw)["authUrl"])
        self.assertEqual((url.scheme, url.netloc, url.path), ("https", "auth.openai.com", "/authorize"))
        params = {key: values[0] for key, values in parse_qs(url.query).items()}
        self.assertEqual(params["state"], auth.pending["state"])
        self.assertEqual(params["nonce"], auth.pending["nonce"])
        self.assertGreaterEqual(len(params["state"]), 43)
        self.assertEqual(params["code_challenge_method"], "S256")
        expected = base64.urlsafe_b64encode(hashlib.sha256(auth.pending["verifier"].encode()).digest()).decode().rstrip("=")
        self.assertEqual(params["code_challenge"], expected)
        self.assertEqual(urlsplit(params["redirect_uri"]).hostname, "127.0.0.1")
        self.assertNotIn(auth.pending["verifier"].encode(), raw)
        for secret in (b"access_token", b"refresh_token", b"id_token"):
            self.assertNotIn(secret, raw)
        terminal_result = auth.login()
        self.assertEqual(opened, [terminal_result["authUrl"]])

    def test_retained_management_cookie_supplies_only_oauth_csrf_after_reload(self):
        for operation in ("login", "logout"):
            with self.subTest(operation=operation):
                cookie, management = self.unlock()
                handle = cookie.split("=")[1]
                code, raw, response = self.request("POST", "/api/home/session",
                    headers={"Cookie": cookie}, body={"purpose": "oauth"})
                oauth = json.loads(raw)
                self.assertEqual(code, 200)
                self.assertEqual(response["Set-Cookie"].split(";")[0], cookie)
                self.assertFalse(oauth["management"])
                self.assertTrue(oauth["csrf"])
                self.assertNotEqual(oauth["csrf"], management["csrf"])
                self.assertEqual(self.account.sessions[handle]["csrf"], management["csrf"])
                self.assertTrue(self.account.sessions[handle]["manage"])
                # The new OAuth token cannot borrow management, even with proof.
                for body in ({"operation": "cancel"},
                             {"operation": "login", "registration": "private-registration"}):
                    self.assertEqual(self.request("POST", headers={"Cookie": cookie,
                        "X-Reader-CSRF": oauth["csrf"], "X-Reader-Host-Capability": "host-proof"},
                        body=body)[0], 403)
                self.assertTrue(json.loads(self.request(headers={"Cookie": cookie,
                    "X-Reader-Host-Capability": "host-proof"})[1])["management"])
                # The original management CSRF still works after OAuth creation.
                self.assertEqual(self.account.sessions[handle]["csrf"], management["csrf"])
                code, raw, _ = self.request("POST", headers={"Cookie": cookie,
                    "X-Reader-CSRF": oauth["csrf"]}, body={"operation": operation})
                self.assertEqual(code, 200)
                self.assertFalse(json.loads(raw)["management"])
        self.assertEqual(self.auth.calls, ["login", "logout"])

    def test_registration_selection_requires_current_capability_and_management_csrf(self):
        for scope in ("oauth", "management"):
            for capability in (None, "wrong", "host-proof"):
                for registration in (None, "", "private-registration", "unknown-registration"):
                    with self.subTest(scope=scope, capability=capability, registration=registration):
                        cookie, proof = self.oauth_session() if scope == "oauth" else self.unlock()
                        headers = {"Cookie": cookie, "X-Reader-CSRF": proof["csrf"]}
                        if capability is not None:
                            headers["X-Reader-Host-Capability"] = capability
                        before = len(self.auth.calls)
                        code, _, _ = self.request("POST", headers=headers,
                            body={"operation": "login", "registration": registration})
                        allowed = not registration or (scope == "management" and capability == "host-proof")
                        self.assertEqual(code, 200 if allowed else 403)
                        self.assertEqual(len(self.auth.calls), before + int(allowed))
                        if allowed:
                            self.assertEqual(self.auth.registrations[-1], registration)

    def test_oauth_operations_retain_all_independent_request_guards(self):
        for operation in ("login", "logout"):
            with self.subTest(operation=operation):
                cookie, proof = self.oauth_session()
                headers = {"Cookie": cookie, "X-Reader-CSRF": proof["csrf"]}
                for forged in ({"Host": "attacker.invalid", "Origin": "http://attacker.invalid"},
                               {"Origin": None}, {"Origin": "null"}, {"Origin": "https://attacker.invalid"},
                               {"X-Reader-CSRF": ""}, {"X-Reader-CSRF": "wrong"}, {"Cookie": ""}):
                    expected = 421 if "Host" in forged else 403
                    self.assertEqual(self.request("POST", headers={**headers, **forged},
                        body={"operation": operation})[0], expected)
                for field in ("Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "Tailscale-User-Login"):
                    self.assertEqual(self.request("POST", headers={**headers, field: ""},
                        body={"operation": operation})[0], 403)
                    self.assertEqual(self.request("POST", "/api/home/session", headers={field: ""},
                        body={"purpose": "oauth"})[0], 403)
                self.assertEqual(self.request("POST", ingress="proxy", headers=headers,
                    body={"operation": operation})[0], 403)
                # No CSRF header, independently of a missing cookie.
                self.assertEqual(self.request("POST", headers={"Cookie": cookie},
                    body={"operation": operation})[0], 403)
        self.assertEqual(self.request("POST", "/api/home/session", ingress="proxy",
            body={"purpose": "oauth"})[0], 403)
        self.assertEqual(self.auth.calls, [])

    def test_oauth_sessions_expire_and_remain_bound_to_origin_and_ingress(self):
        for elapsed in (901, 28801):
            for operation in ("login", "logout"):
                cookie, proof = self.oauth_session()
                handle = cookie.split("=")[1]
                origin = f"http://127.0.0.1:{self.servers['admin'].server_port}"
                self.assertIsNone(self.account.session(handle, "proxy", origin))
                with self.assertRaises(PermissionError):
                    self.account.mutate(handle, proof["csrf"], "admin", "http://127.0.0.1:1", operation)
                self.now += elapsed
                self.assertEqual(self.request("POST", headers={"Cookie": cookie, "X-Reader-CSRF": proof["csrf"]},
                    body={"operation": operation})[0], 403)
        self.assertEqual(self.auth.calls, [])

    def test_real_non_loopback_socket_peer_cannot_obtain_or_use_oauth_authority(self):
        # Discover the local interface address without sending any packets.
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("192.0.2.1", 9))
            address = probe.getsockname()[0]
        self.assertNotEqual(address, LOOPBACK_HOST)
        server = ThreadingHTTPServer((address, 0), handler_for_home(self.inventory, self.account, capability="host-proof"))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close(), thread.join()))
        self.servers["nonloopback"] = server
        origin = f"http://127.0.0.1:{server.server_port}"
        handle, proof = self.account.create("", "admin", origin, manage=True)
        cookie = "ReaderHomeAdmin=" + handle
        for operation in ("login", "logout"):
            self.assertEqual(self.request("POST", ingress="nonloopback", connect_host=address,
                headers={"Host": f"127.0.0.1:{server.server_port}", "Origin": f"http://127.0.0.1:{server.server_port}",
                         "Cookie": cookie, "X-Reader-CSRF": proof["csrf"], "X-Reader-Host-Capability": "host-proof"},
                body={"operation": operation})[0], 403)
        self.assertEqual(self.request("POST", "/api/home/session", ingress="nonloopback", connect_host=address,
            headers={"Host": f"127.0.0.1:{server.server_port}", "Origin": f"http://127.0.0.1:{server.server_port}"},
            body={"purpose": "oauth"})[0], 403)
        self.assertEqual(self.auth.calls, [])

    def test_static_root_is_independent_and_document_routes_stay_document(self):
        root_html = self.request(path="/")[1]
        self.assertIn(b"Lagrangian", root_html)
        self.assertNotIn("내 문서".encode(), root_html)
        self.assertEqual(self.request(path="/index.html")[0], 200)
        for path in ("/document.html", "/service-worker.js", "/auth/callback?code=fake", "/api/offline"):
            self.assertEqual(self.request(path=path)[0], 404)
        self.assertEqual(self.auth.calls, [])
        self.assertEqual(self.provider.calls, 0)
        self.assertNotEqual(home_assets()["/"], reader_assets()["/"][0])
        actual = reader_assets()["/"][0].read_text()
        homepage = home_assets()["/"].read_text()
        pattern = r'class="reader-logo-base".*?d="([^"]+)"'
        self.assertEqual(re.search(pattern, actual, re.S)[1], re.search(pattern, homepage, re.S)[1])

    def test_settings_trigger_and_card_structure(self):
        class Elements(HTMLParser):
            def __init__(self):
                super().__init__()
                self.stack = []
                self.elements = []

            def handle_starttag(self, tag, attrs):
                attrs = dict(attrs)
                self.elements.append((tag, attrs, tuple(self.stack)))
                if tag not in {"input", "link", "meta", "br"}:
                    self.stack.append((tag, attrs))

            def handle_startendtag(self, tag, attrs):
                self.elements.append((tag, dict(attrs), tuple(self.stack)))

            def handle_endtag(self, tag):
                for i in range(len(self.stack) - 1, -1, -1):
                    if self.stack[i][0] == tag:
                        del self.stack[i:]
                        break

        parsed = Elements()
        parsed.feed(home_assets()["/"].read_text())
        by_id = {attrs["id"]: (tag, attrs, parents) for tag, attrs, parents in parsed.elements if "id" in attrs}
        tag, trigger, _ = by_id["settings-open"]
        self.assertEqual((tag, trigger["type"], trigger["aria-label"], trigger["title"]), ("button", "button", "설정", "설정"))
        inside = [(tag, attrs) for tag, attrs, parents in parsed.elements if any(a.get("id") == "settings-open" for _, a in parents)]
        svg = next(attrs for tag, attrs in inside if tag == "svg")
        self.assertEqual((svg["class"], svg["viewbox"], svg["width"], svg["height"], svg["aria-hidden"]), ("settings-dial-icon", "0 0 24 24", "20", "20", "true"))
        shapes = [(tag, attrs) for tag, attrs in inside if tag in {"circle", "ellipse", "path"}]
        self.assertEqual(shapes, [
            ("circle", {"cx": "12", "cy": "12", "r": "7.5", "fill": "none", "stroke": "currentColor", "stroke-width": "1.6"}),
            ("ellipse", {"cx": "12", "cy": "12", "rx": "10.2", "ry": "4.4", "transform": "rotate(-38 12 12)", "fill": "none", "stroke": "currentColor", "stroke-width": "1.5"}),
            ("circle", {"cx": "20", "cy": "5.7", "r": "1.55", "fill": "currentColor"}),
            ("circle", {"class": "settings-dial-accent", "cx": "15.4", "cy": "14.9", "r": "2", "fill": "var(--accent)", "stroke": "currentColor", "stroke-width": "1.25"}),
        ])
        for element_id in ("reader-theme", "account-title", "service-title"):
            self.assertTrue(any("panel" in a.get("class", "").split() for _, a in by_id[element_id][2]))
        self.assertTrue(any(tag == "details" and "service-panel" in attrs.get("class", "").split() for tag, attrs, _ in parsed.elements))
        direct = [(tag, attrs.get("class")) for tag, attrs, parents in parsed.elements
                  if parents and parents[-1][1].get("id") == "settings"]
        self.assertEqual(direct, [("div", "settings-heading"), ("div", "settings-body")])
        for element_id in ("reader-theme", "account-title", "service-title"):
            self.assertTrue(any(a.get("class") == "settings-body" for _, a in by_id[element_id][2]))
        unlock = by_id["unlock"]
        self.assertIn("hidden", unlock[1])
        host_details = next((attrs for tag, attrs, parents in parsed.elements
                             if tag == "details" and attrs.get("class") == "host-unlock"
                             and any(a.get("id") == "unlock" for _, a in parents)), None)
        self.assertIsNotNone(host_details)
        self.assertNotIn("open", host_details)
        self.assertTrue(any(a.get("class") == "host-unlock-body" for _, a in by_id["host-proof"][2]))
        for element_id in ("login", "cancel", "logout"):
            self.assertTrue(any(a.get("class") == "account-actions" for _, a in by_id[element_id][2]))

    def test_exact_host_origin_and_proxy_locality(self):
        for host in ("attacker.invalid", "127.0.0.1", "home.example", "home.example:8443@attacker.invalid"):
            self.assertEqual(self.request(headers={"Host": host})[0], 421)
        for origin in (None, "null", "https://attacker.invalid", "http://127.0.0.1:1", "https://home.example:8443/"):
            self.assertEqual(self.request("POST", "/api/home/session", headers={"Origin": origin})[0], 403)
        cookie, proof = self.unlock()
        for field in ("Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "Tailscale-User-Login"):
            self.assertEqual(self.request("POST", headers={"Cookie": cookie, "X-Reader-CSRF": proof["csrf"], field: ""}, body={"operation": "login"})[0], 403)
        for ingress in ("admin", "proxy"):
            self.assertEqual(self.request("POST", ingress=ingress, headers={"Cookie": cookie, "X-Reader-CSRF": proof["csrf"]}, body={"operation": "login"})[0], 200 if ingress == "admin" else 403)

    def test_duplicate_host_and_origin_rejected(self):
        server = self.servers["admin"]
        connection = HTTPConnection("127.0.0.1", server.server_port)
        connection.putrequest("GET", "/", skip_host=True)
        connection.putheader("Host", f"127.0.0.1:{server.server_port}")
        connection.putheader("Host", "attacker.invalid")
        connection.endheaders()
        response = connection.getresponse()
        self.assertEqual(response.status, 421)
        response.read(); connection.close()
        connection = HTTPConnection("127.0.0.1", server.server_port)
        connection.putrequest("POST", "/api/home/session")
        connection.putheader("Origin", f"http://127.0.0.1:{server.server_port}")
        connection.putheader("Origin", f"http://127.0.0.1:{server.server_port}")
        connection.putheader("Content-Type", "application/json")
        connection.putheader("Content-Length", "2")
        connection.endheaders(b"{}")
        response = connection.getresponse()
        self.assertEqual(response.status, 403)
        response.read(); connection.close()

    def test_sessions_csrf_rotation_expiry_and_no_remote_identity(self):
        cookie, proof = self.unlock()
        self.assertEqual(len(proof["csrf"]), 43)
        self.assertIsNone(self.account.session(cookie.split("=")[1], "admin", "http://127.0.0.1:1"))
        transport = self.request("POST", "/api/home/session")[2]["Set-Cookie"]
        for attribute in ("Path=/api/home/", "HttpOnly", "SameSite=Strict"):
            self.assertIn(attribute, transport)
        self.assertNotIn("Domain=", transport)
        self.assertNotIn("Secure", transport)
        for csrf in ("", "incorrect"):
            self.assertEqual(self.request("POST", headers={"Cookie": cookie, "X-Reader-CSRF": csrf}, body={"operation": "logout"})[0], 403)
        cookie, proof = self.unlock()
        headers = {"Cookie": cookie, "X-Reader-CSRF": proof["csrf"]}
        status, _, result = self.request("POST", headers=headers, body={"operation": "login"})
        self.assertEqual(status, 200)
        self.assertNotEqual(result["Set-Cookie"].split(";")[0], cookie)
        self.assertEqual(self.request("POST", headers=headers, body={"operation": "cancel"})[0], 403)
        cookie, proof = self.unlock()
        self.now += 901
        self.assertEqual(self.request("POST", headers={"Cookie": cookie, "X-Reader-CSRF": proof["csrf"]}, body={"operation": "logout"})[0], 403)
        remote, remote_proof = self.unlock("proxy")
        self.assertFalse(remote_proof["management"])
        copied = "ReaderHomeAdmin=" + remote.split("=")[1]
        self.assertEqual(self.request("POST", headers={"Cookie": copied, "X-Reader-CSRF": remote_proof["csrf"]}, body={"operation": "login"})[0], 403)
        self.assertIn("Secure", self.request("POST", "/api/home/session", ingress="proxy")[2]["Set-Cookie"])
        self.assertEqual(self.request("POST", headers={"Cookie": remote, "X-Reader-CSRF": remote_proof["csrf"]}, body={"operation": "login"})[0], 403)
        for ingress in ("admin", "proxy"):
            raw = self.request(ingress=ingress)[1]
            for secret in (b"private-registration", b"private@example", b"access_token", b"host-proof"):
                self.assertNotIn(secret, raw)

    def test_logout_invalidates_every_tab_and_reports_unconfirmed_revocation(self):
        self.auth.signed_in = True
        cookie, proof = self.unlock()
        other, _ = self.unlock()
        result = self.request("POST", headers={"Cookie": cookie, "X-Reader-CSRF": proof["csrf"]}, body={"operation": "logout"})
        self.assertFalse(json.loads(result[1])["revocationConfirmed"])
        self.assertFalse(self.auth.pending)
        self.assertFalse(self.account.sessions)
        self.assertIn("Max-Age=0", result[2]["Set-Cookie"])
        self.assertNotIn(other.split("=")[1], self.account.sessions)

    def test_read_only_session_flood_cannot_evict_or_rotate_management(self):
        cookie, proof = self.unlock()
        handle = cookie.split("=")[1]
        for _ in range(257):
            status, raw, headers = self.request("POST", "/api/home/session", ingress="proxy",
                headers={"Cookie": "__Secure-ReaderHomeView=" + handle})
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(raw)["csrf"], "")
            self.assertFalse(json.loads(raw)["management"])
            self.assertIn("Max-Age=0", headers["Set-Cookie"])
        # Even an unprivileged admin request carrying a copied handle cannot
        # remove the existing management session.
        self.request("POST", "/api/home/session", headers={"Cookie": cookie})
        self.assertEqual(set(self.account.sessions), {handle})
        self.assertTrue(json.loads(self.request(headers={"Cookie": cookie, "X-Reader-Host-Capability": "host-proof"})[1])["management"])
        self.assertEqual(self.request("POST", headers={"Cookie": cookie, "X-Reader-CSRF": proof["csrf"],
            "X-Reader-Host-Capability": "host-proof"},
            body={"operation": "cancel"})[0], 200)

    def test_oauth_session_flood_cannot_evict_management(self):
        cookie, proof = self.unlock()
        handle = cookie.split("=")[1]
        status, raw, headers = self.request("POST", "/api/home/session",
            headers={"Cookie": cookie}, body={"purpose": "oauth"})
        self.assertEqual(status, 200)
        self.assertEqual(headers["Set-Cookie"].split(";")[0], cookie)
        self.assertTrue(json.loads(raw)["csrf"])
        self.assertNotEqual(json.loads(raw)["csrf"], proof["csrf"])
        self.assertTrue(self.account.sessions[handle]["manage"])
        for _ in range(300):
            created = self.request("POST", "/api/home/session", body={"purpose": "oauth"})
            self.assertEqual(created[0], 200)
            self.assertFalse(json.loads(created[1])["management"])
        self.assertTrue(self.account.sessions[handle]["manage"])
        self.assertLessEqual(len(self.account.sessions), 256)
        self.assertEqual(self.request("POST", headers={"Cookie": cookie, "X-Reader-CSRF": proof["csrf"],
            "X-Reader-Host-Capability": "host-proof"}, body={"operation": "cancel"})[0], 200)

    def test_oauth_session_cannot_evict_a_full_management_session_table(self):
        origin = f"http://127.0.0.1:{self.servers['admin'].server_port}"
        sessions = [self.account.create("", "admin", origin, manage=True) for _ in range(256)]
        self.assertEqual(self.request("POST", "/api/home/session", body={"purpose": "oauth"})[0], 403)
        self.assertEqual(set(self.account.sessions), {handle for handle, _ in sessions})
        handle, management = sessions[0]
        same, oauth = self.account.create(handle, "admin", origin, oauth=True)
        self.assertEqual(same, handle)
        self.assertTrue(oauth["csrf"])
        self.assertTrue(self.account.mutate(handle, management["csrf"], "admin", origin, "cancel")[1]["management"])

    def test_sessions_are_invisible_across_ingress_even_with_matching_origin(self):
        origin = "https://same.example"
        # Exercise binding independently of the HTTP cookie names/authorities.
        admin, _ = self.account.create("", "admin", origin, manage=True)
        proxy, proof = self.account.create(admin, "proxy", origin)
        self.assertEqual(proxy, "")
        self.assertFalse(proof["management"])
        self.assertIsNone(self.account.session(admin, "proxy", origin))
        self.assertIsNone(self.account.session(proxy, "admin", origin))
        self.assertIsNotNone(self.account.session(admin, "admin", origin))
        other, _ = self.account.create(admin, "proxy", origin, manage=True)
        self.assertIsNone(self.account.session(other, "admin", origin))
        self.assertIsNotNone(self.account.session(other, "proxy", origin))
        self.assertIsNotNone(self.account.session(admin, "admin", origin))
        for ingress, cookie in (("proxy", "__Secure-ReaderHomeView=" + admin),
                                ("admin", "ReaderHomeAdmin=" + other)):
            result = json.loads(self.request(ingress=ingress, headers={"Cookie": cookie})[1])
            self.assertFalse(result["management"])
            self.assertNotIn("accounts", result)

    def test_proxy_catalog_fetch_does_not_block_status_or_management(self):
        entered, release = threading.Event(), threading.Event()
        original = self.provider.models

        def blocked_models():
            entered.set()
            if not release.wait(5):
                raise TimeoutError("fixture catalog was not released")
            return original()

        self.provider.models = blocked_models
        cookie, proof = self.unlock()
        with ThreadPoolExecutor(max_workers=2) as pool:
            catalog = pool.submit(self.request, path="/api/home/models", ingress="proxy")
            try:
                self.assertTrue(entered.wait(1))
                status = pool.submit(self.request, headers={"Cookie": cookie, "X-Reader-Host-Capability": "host-proof"}).result(timeout=1)
                self.assertTrue(json.loads(status[1])["management"])
                mutation = pool.submit(self.request, "POST", headers={"Cookie": cookie,
                    "X-Reader-CSRF": proof["csrf"], "X-Reader-Host-Capability": "host-proof"},
                    body={"operation": "cancel"}).result(timeout=1)
                self.assertEqual(mutation[0], 200)
                self.assertFalse(catalog.done())
            finally:
                release.set()
            result = json.loads(catalog.result(timeout=2)[1])
        self.assertEqual(result["state"], "available")
        self.assertEqual(result["version"], json.loads(mutation[1])["version"])

    def test_configured_loopback_url_matches_exact_admin_authority(self):
        server = self.servers["admin"]
        configured = reader_url(f"http://{LOOPBACK_HOST}:{server.server_port}")
        self.assertEqual(configured, f"http://{LOOPBACK_HOST}:{server.server_port}/")
        self.assertEqual(self.request(path="/", headers={"Host": configured.split("/")[2]})[0], 200)
        for host in ("localhost", "[::1]"):
            self.assertIsNone(reader_url(f"http://{host}:{server.server_port}/"))
            self.assertEqual(self.request(headers={"Host": f"{host}:{server.server_port}"})[0], 421)
        self.inventory.observe()
        self.assertTrue(all(reader_url(v["local"]) == v["local"]
                            for d in self.inventory.documents for v in d["variants"]))
        # The common link adapter must be delivered on both independent origins.
        self.assertEqual(home_assets()["/ui/reader-links.js"], reader_assets()["/ui/reader-links.js"][0])
        self.assertEqual(self.request(path="/ui/reader-links.js")[0], 200)

    def test_no_store_cookie_scope_catalog_uncertainty_and_absolute_expiry(self):
        cookie, proof = self.unlock()
        self.provider.fail = True
        result = self.request(path="/api/home/models")
        self.assertEqual(json.loads(result[1])["state"], "reauthentication")
        self.assertEqual(result[2]["Cache-Control"], "no-store")
        for _ in range(33):
            self.now += 880
            self.request(headers={"Cookie": cookie})
        self.assertEqual(self.request("POST", headers={"Cookie": cookie, "X-Reader-CSRF": proof["csrf"],
            "X-Reader-Host-Capability": "host-proof"}, body={"operation": "cancel"})[0], 403)

    def test_inventory_sanitization_empty_error_and_stale(self):
        inventory = self.inventory
        inventory.observe()
        result = inventory.snapshot(local=False)
        raw = json.dumps(result)
        self.assertNotIn("/private/source", raw)
        self.assertNotIn("javascript", raw)
        self.assertEqual(len(result["documents"]), 2)
        original = inventory.manager.parent_profiles
        same_names = original()
        same_names[1]["name"] = same_names[0]["name"]
        inventory.manager.parent_profiles = lambda: same_names
        inventory.observe()
        self.assertEqual(len({item["id"] for item in inventory.snapshot()["documents"]}), 2)
        inventory.manager.parent_profiles = original
        self.assertEqual(result["documents"][0]["state"], "ready")
        inventory.manager.mode = "timeout"
        inventory.observe()
        self.assertEqual(inventory.snapshot()["documents"][0]["state"], "stale")
        inventory.manager.mode = "empty"
        inventory.observe()
        self.assertEqual(inventory.snapshot()["documents"], [])
        inventory.manager.mode = "error"
        inventory.observe()
        self.assertIn("설정", inventory.snapshot()["error"])
        for value in ("javascript:alert(1)", "https://user:password@example.com", "https://example.com/path", "https://example.com?secret=x", "http://remote.example", "//remote.example", "https://example.com:invalid"):
            self.assertIsNone(reader_url(value))


    def test_stopped_unavailable_compiling_unknown_and_nonblocking_observation(self):
        for mode in ("stopped", "unavailable", "compiling"):
            self.inventory.manager.mode = mode
            self.inventory.observe()
            self.assertEqual(self.inventory.snapshot()["documents"][0]["state"], mode)
        self.inventory.observations.clear()
        self.inventory.manager.mode = "timeout"
        self.inventory.observe()
        self.assertEqual(self.inventory.snapshot()["documents"][0]["state"], "unknown")
        blocker = threading.Event()
        previous = self.inventory.manager.request
        self.inventory.manager.request = lambda *_a, **_k: blocker.wait(2)
        self.inventory.started = None
        start = time.monotonic()
        self.inventory.snapshot()
        self.assertLess(time.monotonic() - start, .1)
        blocker.set()
        self.inventory.manager.request = previous

    def test_one_host_owns_pending_login_for_each_auth_directory(self):
        directory = Path(self.temp.name)
        with claim_host(directory):
            with self.assertRaises(BlockingIOError):
                claim_host(directory)
        with claim_host(directory):
            pass

    def test_restart_and_credential_change_invalidate_session(self):
        cookie, proof = self.unlock()
        self.auth.signed_in = True
        self.assertEqual(self.request("POST", headers={"Cookie": cookie, "X-Reader-CSRF": proof["csrf"]}, body={"operation": "logout"})[0], 403)
        cookie, proof = self.unlock()
        fresh = HomeAccount(self.auth, self.provider)
        with self.assertRaises(PermissionError):
            fresh.mutate(cookie.split("=")[1], proof["csrf"], "admin", "http://127.0.0.1", "logout")

    def test_legacy_name_prefix_is_sanitized_without_altering_identity(self):
        from flow_reader.services.homepage import sanitize_project_name
        self.assertEqual(sanitize_project_name("Typst always preview · Partial Differential Equations"), "Partial Differential Equations")
        self.assertEqual(sanitize_project_name("typst-always-preview: Ewald Summation"), "Ewald Summation")
        self.assertEqual(sanitize_project_name("TYPST ALWAYS PREVIEW - Complex Analysis"), "Complex Analysis")
        self.assertEqual(sanitize_project_name("Typst always preview – Smooth Manifolds"), "Smooth Manifolds")

        original = self.inventory.manager.parent_profiles
        self.inventory.manager.parent_profiles = lambda: [
            {"id": "typst-pde", "name": "Typst always preview · Partial Differential Equations",
             "port": 25001, "label": "io.legacy.pde", "publicURL": "https://paged.example"},
        ]
        self.addCleanup(lambda: setattr(self.inventory.manager, "parent_profiles", original))
        self.inventory.observe()
        docs = self.inventory.snapshot(local=True)["documents"]
        self.assertEqual(docs[0]["id"], "typst-pde")
        self.assertEqual(docs[0]["name"], "Partial Differential Equations")
        self.assertEqual(docs[0]["defaultViewer"], "html")

    def test_project_settings_session_works_on_both_ingresses_and_never_grants_account_authority(self):
        self.inventory.manager.data = Path(self.temp.name) / "reader"
        self.inventory.manager.data.mkdir(parents=True, exist_ok=True)
        profiles_path = self.inventory.manager.data.parent / "profiles.json"
        profiles_path.write_text(json.dumps({
            "schemaVersion": 1,
            "selectedID": "p1",
            "profiles": [{"id": "p1", "name": "편미분방정식", "port": 25001}],
        }), encoding="utf-8")
        self.inventory.observe()

        # Verify project-settings CSRF works on both admin and proxy ingress.
        for ingress, new_name, viewer in (
            ("admin", "Partial Differential Equations", "pdf"),
            ("proxy", "PDE Notes", "html"),
        ):
            with self.subTest(ingress=ingress):
                status, raw, headers = self.request("POST", "/api/home/session", ingress=ingress,
                                                    body={"purpose": "project-settings"})
                self.assertEqual(status, 200)
                proof = json.loads(raw)
                self.assertFalse(proof["management"])
                self.assertEqual(proof["purpose"], "project-settings")
                self.assertEqual(len(proof["csrf"]), 43)
                cookie = headers["Set-Cookie"].split(";")[0]
                req_headers = {"Cookie": cookie, "X-Reader-CSRF": proof["csrf"]}

                # Must NEVER authorize OAuth or host management!
                for op in ("login", "logout", "cancel"):
                    self.assertEqual(self.request("POST", "/api/home/account", ingress=ingress,
                                                  headers=req_headers, body={"operation": op})[0], 403)
                self.assertEqual(self.auth.calls, [])

                # Update project name and defaultViewer.
                code, updated_raw, _ = self.request("POST", "/api/home/projects/p1", ingress=ingress,
                                                    headers=req_headers,
                                                    body={"name": new_name, "defaultViewer": viewer})
                self.assertEqual(code, 200)
                updated = json.loads(updated_raw)
                self.assertEqual(updated, {"id": "p1", "name": new_name, "defaultViewer": viewer})

                # Next GET /api/home/documents reflects immediately.
                docs = json.loads(self.request("GET", "/api/home/documents", ingress=ingress)[1])["documents"]
                p1 = next(d for d in docs if d["id"] == "p1")
                self.assertEqual(p1["name"], new_name)
                self.assertEqual(p1["defaultViewer"], viewer)

        # Persisted atomically to project-prefs.json and synced to profiles.json.
        prefs = json.loads((self.inventory.manager.data / "project-prefs.json").read_text(encoding="utf-8"))
        self.assertEqual(prefs["projects"]["p1"]["name"], "PDE Notes")
        self.assertEqual(prefs["projects"]["p1"]["defaultViewer"], "html")
        synced = json.loads(profiles_path.read_text(encoding="utf-8"))
        self.assertEqual(synced["profiles"][0]["name"], "PDE Notes")

        # External canonical edit to profiles.json takes precedence over stale project-prefs.json.
        original = self.inventory.manager.parent_profiles
        self.inventory.manager.parent_profiles = lambda: [
            {"id": "p1", "name": "Native App Renamed PDE", "defaultViewer": "pdf", "port": 25001,
             "publicURL": "https://paged.example"},
        ]
        self.addCleanup(lambda: setattr(self.inventory.manager, "parent_profiles", original))
        self.inventory.observe()
        refreshed = self.inventory.snapshot(local=True)["documents"][0]
        self.assertEqual(refreshed["name"], "Native App Renamed PDE")
        self.assertEqual(refreshed["defaultViewer"], "pdf")
        self.inventory.manager.parent_profiles = original
        self.inventory.observe()

        # Calling update_project on a fresh unobserved inventory must not deadlock.
        fresh_inv = HomeInventory(FakeManager(), interval=30)
        self.addCleanup(fresh_inv.close)
        updated_fresh = fresh_inv.update_project("p1", name="No Deadlock")
        self.assertEqual(updated_fresh["name"], "No Deadlock")

        # Reject invalid names, invalid defaultViewer, missing CSRF, bad origin, unknown project.
        status, raw, headers = self.request("POST", "/api/home/session", body={"purpose": "project-settings"})
        cookie = headers["Set-Cookie"].split(";")[0]
        csrf = json.loads(raw)["csrf"]
        valid_headers = {"Cookie": cookie, "X-Reader-CSRF": csrf}
        for bad_body in (
            {},
            {"name": ""},
            {"name": "   "},
            {"name": "bad\x00name"},
            {"name": "x" * 201},
            {"defaultViewer": "paged"},
            {"unknown": "field"},
        ):
            self.assertEqual(self.request("POST", "/api/home/projects/p1", headers=valid_headers, body=bad_body)[0], 400)
        self.assertEqual(self.request("POST", "/api/home/projects/unknown-id", headers=valid_headers, body={"name": "OK"})[0], 404)
        self.assertEqual(self.request("POST", "/api/home/projects/p1", headers={"Cookie": cookie, "X-Reader-CSRF": "wrong"}, body={"name": "OK"})[0], 403)
        self.assertEqual(self.request("POST", "/api/home/projects/p1", headers={**valid_headers, "Origin": "https://evil.invalid"}, body={"name": "OK"})[0], 403)

        # Early 403 must fire before reading body (even with oversized Content-Length).
        server = self.servers["admin"]
        conn = HTTPConnection("127.0.0.1", server.server_port, timeout=3)
        conn.putrequest("POST", "/api/home/projects/p1", skip_host=True)
        conn.putheader("Host", f"127.0.0.1:{server.server_port}")
        conn.putheader("Origin", f"http://127.0.0.1:{server.server_port}")
        conn.putheader("Content-Type", "application/json")
        conn.putheader("Content-Length", "999999")
        conn.endheaders()
        resp = conn.getresponse()
        resp.read()
        conn.close()
        self.assertEqual(resp.status, 403)

    def test_project_settings_csrf_mismatch_preserves_management_cookie_and_ignores_stale_capability(self):
        mgmt_cookie, mgmt_proof = self.unlock()
        # Stale X-Reader-Host-Capability must NOT fail project-settings session creation.
        status, raw, headers = self.request(
            "POST", "/api/home/session",
            headers={"Cookie": mgmt_cookie, "X-Reader-Host-Capability": "stale-capability"},
            body={"purpose": "project-settings"},
        )
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(raw)["csrf"])

        # Project-settings CSRF mismatch must return 403 WITHOUT clearing the management cookie.
        code, _, err_headers = self.request(
            "POST", "/api/home/projects/p1",
            headers={"Cookie": mgmt_cookie, "X-Reader-CSRF": "wrong-csrf"},
            body={"name": "Should Fail"},
        )
        self.assertEqual(code, 403)
        self.assertNotIn("Set-Cookie", err_headers)

        # Management session remains intact and usable.
        acct = json.loads(self.request(headers={"Cookie": mgmt_cookie, "X-Reader-Host-Capability": "host-proof"})[1])
        self.assertTrue(acct["management"])

    def test_sync_parent_profile_returns_false_when_unmatched_or_unwritable(self):
        from flow_reader.services.homepage import _sync_parent_profile
        reader_dir = Path(self.temp.name) / "sync-test" / "reader"
        reader_dir.mkdir(parents=True)
        self.assertFalse(_sync_parent_profile(reader_dir, "p1", name="Renamed"))
        profiles_path = reader_dir.parent / "profiles.json"
        profiles_path.write_text(json.dumps({"schemaVersion": 1, "profiles": [{"id": "other", "name": "Other"}]}))
        self.assertFalse(_sync_parent_profile(reader_dir, "p1", name="Renamed"))
        profiles_path.write_text(json.dumps({"schemaVersion": 1, "profiles": [{"id": "p1", "name": "Old"}]}))
        self.assertTrue(_sync_parent_profile(reader_dir, "p1", name="Renamed"))


if __name__ == "__main__":
    unittest.main()
