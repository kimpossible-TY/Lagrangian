"""Host account presentation and in-memory browser authority, never credentials."""
import hmac
import secrets
import threading
import time

from flow_reader.services.chat_auth import ChatProviderError

OAUTH_OPERATIONS = frozenset({"login", "logout"})


class HomeAccount:
    def __init__(self, auth, provider, *, clock=time.monotonic):
        self.auth, self.provider, self.clock = auth, provider, clock
        self.lock = threading.RLock()
        self.sessions = {}
        self.version, self.fingerprint = 0, None
        self.instance = secrets.token_urlsafe(16)

    def sync(self):
        status = self.auth.status()
        # Any credential write (including a rotating refresh in another Reader)
        # invalidates browser proof. Credential contents stay with ChatAuth.
        try:
            stamp = self.auth.path.stat().st_mtime_ns
        except FileNotFoundError:
            stamp = None
        fingerprint = (status["signedIn"], status.get("active"), stamp)
        if self.fingerprint is not None and fingerprint != self.fingerprint:
            self.invalidate()
        self.fingerprint = fingerprint
        return status

    def invalidate(self):
        self.sessions.clear()
        self.version += 1

    def session(self, handle, ingress, origin):
        now = self.clock()
        # Bound memory; expire all namespaces, even when no cookie is presented.
        self.sessions = {k: v for k, v in self.sessions.items()
                         if now - v["seen"] < 900 and now - v["created"] < 28800}
        session = self.sessions.get(handle)
        if session and session["ingress"] == ingress and session["origin"] == origin:
            session["seen"] = now
            return session
        return None

    def create(self, handle, ingress, origin, *, manage=False, oauth=False, project_settings=False):
        with self.lock:
            self.sync()
            # Read-only ingress has no browser authority to retain or rotate.
            # An OAuth-only or project-settings request also must not evict or replace a management session.
            if not manage and not oauth and not project_settings:
                return "", {"csrf": "", "management": False, **self.envelope()}
            existing = self.session(handle, ingress, origin)
            if project_settings and not manage and not oauth:
                if existing:
                    csrf = existing.setdefault("project_settings_csrf", secrets.token_urlsafe(32))
                    return handle, {"csrf": csrf, "management": False, "purpose": "project-settings", **self.envelope()}
                if len(self.sessions) >= 256:
                    victims = [key for key, value in self.sessions.items() if not value["manage"]]
                    if not victims:
                        raise PermissionError("브라우저 세션 한도에 도달했습니다.")
                    del self.sessions[min(victims, key=lambda key: self.sessions[key]["seen"])]
                handle, csrf, now = secrets.token_urlsafe(32), secrets.token_urlsafe(32), self.clock()
                self.sessions[handle] = {"csrf": "", "project_settings_csrf": csrf,
                                         "manage": False, "oauth": False, "project_settings": True,
                                         "ingress": ingress, "origin": origin, "created": now, "seen": now}
                return handle, {"csrf": csrf, "management": False, "purpose": "project-settings", **self.envelope()}
            if existing and existing["manage"] and not manage:
                # A reload retains the HttpOnly cookie but loses module-memory
                # proof. Supply only OAuth authority without revealing or rotating
                # the management CSRF, or replacing the management session.
                csrf = existing.setdefault("oauth_csrf", secrets.token_urlsafe(32))
                return handle, {"csrf": csrf, "management": False, **self.envelope()}
            if existing:
                self.sessions.pop(handle)
            if len(self.sessions) >= 256:
                victims = [key for key, value in self.sessions.items() if not value["manage"]]
                if not victims:
                    if not manage:
                        raise PermissionError("브라우저 세션 한도에 도달했습니다.")
                    victims = list(self.sessions)
                del self.sessions[min(victims, key=lambda key: self.sessions[key]["seen"])]
            handle, csrf, now = secrets.token_urlsafe(32), secrets.token_urlsafe(32), self.clock()
            self.sessions[handle] = {"csrf": csrf, "manage": manage, "oauth": oauth, "ingress": ingress,
                                     "origin": origin, "created": now, "seen": now}
            return handle, {"csrf": csrf, "management": manage, **self.envelope()}

    def verify_project_settings(self, handle, csrf, ingress, origin):
        with self.lock:
            session = self.session(handle, ingress, origin)
            if not session or not isinstance(csrf, str) or not csrf:
                raise PermissionError("프로젝트 설정 세션이 만료되었습니다. 다시 시도하세요.")
            expected = session.get("project_settings_csrf")
            if expected and hmac.compare_digest(csrf, expected):
                return True
            if session["manage"] and session["csrf"] and hmac.compare_digest(csrf, session["csrf"]):
                return True
            raise PermissionError("프로젝트 설정 세션이 만료되었습니다. 다시 시도하세요.")

    def envelope(self):
        return {"version": self.version, "instance": self.instance}

    def status(self, handle, ingress, origin, *, eligible=False):
        with self.lock:
            status = self.sync()
            session = self.session(handle, ingress, origin)
            management = bool(eligible and session and session["manage"])
            result = {"signedIn": bool(status["signedIn"]), "planEnabled": bool(status["planEnabled"]),
                      "pending": bool(status.get("pending")), "management": management,
                      "eligible": eligible, **self.envelope()}
            if management:
                result.update({key: status.get(key) for key in ("accounts", "active", "notice")})
            return result

    def models(self):
        # Catalog lookup can refresh credentials or wait on an external provider.
        # Keep it independent of browser status and management serialization.
        try:
            models = self.provider.models()
            state, notice = "available", "카탈로그는 실제 모델 사용 가능 여부나 잔여량을 보장하지 않습니다."
        except (ChatProviderError, OSError, ValueError, KeyError, TypeError) as error:
            models = []
            state = "reauthentication" if str(error) == "Sign in again" else "unavailable"
            notice = "다시 로그인하세요." if state == "reauthentication" else "모델 목록을 확인하지 못했습니다."
        with self.lock:
            self.sync()
            return {"models": models, "state": state, "notice": notice, **self.envelope()}

    def mutate(self, handle, csrf, ingress, origin, operation, registration=None):
        with self.lock:
            self.sync()
            session = self.session(handle, ingress, origin)
            management = bool(session and isinstance(csrf, str) and session["manage"]
                              and session["csrf"] and hmac.compare_digest(csrf, session["csrf"]))
            oauth = bool(session and isinstance(csrf, str) and (
                (session["oauth"] and session["csrf"] and hmac.compare_digest(csrf, session["csrf"]))
                or (session.get("oauth_csrf") and hmac.compare_digest(csrf, session["oauth_csrf"]))))
            if (not (management or (oauth and operation in OAUTH_OPERATIONS))
                    or (operation == "login" and registration and not management)):
                raise PermissionError("Mac 확인 세션이 만료되었습니다. 다시 확인하세요.")
            if operation not in {"login", "cancel", "logout"}:
                raise ValueError("Unknown account operation")
            # Invalidate before network work, preventing old tabs from retaining
            # authority while sign-out/revocation is in flight.
            self.invalidate()
            if operation == "login":
                result = self.auth.login(registration, open_browser=False)
            elif operation == "logout":
                result = self.auth.logout()
            else:
                self.auth.close()
                result = {"notice": "로그인을 취소했습니다."}
            self.sync()
            # Rotation must not promote OAuth-only authority to management.
            new_handle, proof = self.create("", ingress, origin,
                manage=management, oauth=oauth)
            # Logout leaves no management session, including the initiating tab.
            if operation == "logout":
                self.sessions.pop(new_handle, None)
                new_handle, proof = "", {"management": False, **self.envelope()}
            return new_handle, {**result, **proof}
