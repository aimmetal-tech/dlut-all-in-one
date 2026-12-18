"""Host-scoped HTTP cookies with the saved tough-cookie JSON format."""

import copy
import re
from datetime import UTC, datetime, timedelta
from email.utils import parsedate_to_datetime
from http.cookies import CookieError, SimpleCookie
from urllib.parse import urlsplit

COOKIE_KEY = re.compile(r"[!#$%&'*+.^_`|~0-9a-zA-Z-]+")
ORIGINS = (".dlut.edu.cn",)


def _timestamp(value):
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _date(value):
    if value in (None, "Infinity"):
        return None
    parsed = datetime.fromisoformat(value)
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _domain(host, domain, host_only):
    return host == domain or not host_only and host.endswith("." + domain)


def _path(path, rule):
    return path == rule or path.startswith(rule if rule.endswith("/") else rule + "/")


class CookieJar:
    def __init__(self):
        self._cookies: dict[tuple[str, str, str], dict] = {}
        self.metadata = {
            "version": "tough-cookie@6.1.0",
            "storeType": "MemoryCookieStore",
            "rejectPublicSuffixes": True,
            "enableLooseMode": False,
            "allowSpecialUseDomain": True,
            "prefixSecurity": "silent",
        }

    @classmethod
    def deserialize(cls, raw):
        if not isinstance(raw, dict) or not isinstance(raw.get("cookies"), list):
            raise TypeError("无效的学校 Cookie 数据")
        jar = cls()
        jar.metadata.update({key: value for key, value in raw.items() if key != "cookies"})
        for row in raw["cookies"]:
            if not isinstance(row, dict) or not all(
                isinstance(row.get(key), str) for key in ("key", "value", "domain", "path")
            ):
                raise ValueError("无效的学校 Cookie 数据")
            domain = row["domain"].lower().lstrip(".")
            if (
                not COOKIE_KEY.fullmatch(row["key"])
                or not row["path"].startswith("/")
                or not (domain == "dlut.edu.cn" or domain.endswith(ORIGINS))
                or any(ord(char) < 32 or ord(char) == 127 for char in row["value"])
            ):
                raise ValueError("无效的学校 Cookie 范围")
            if row.get("expires") not in (None, "Infinity"):
                _date(row["expires"])
            jar._cookies[domain, row["path"], row["key"]] = {**row, "domain": domain}
        return jar

    def serialize(self):
        return {**self.metadata, "cookies": [dict(row) for row in self._cookies.values()]}

    def clone(self):
        return copy.deepcopy(self)

    def matching(self, url, now=None):
        parts = urlsplit(url)
        host, path = (parts.hostname or "").lower(), parts.path or "/"
        now = now or datetime.now(UTC)
        result = []
        for key, value in self._cookies.items():
            domain, rule, _ = key
            expiry = _date(value.get("expires"))
            if expiry is not None and expiry <= now or value.get("secure") and parts.scheme != "https":
                continue
            if _domain(host, domain, value.get("hostOnly", True)) and _path(path, rule):
                result.append(value)
        return sorted(result, key=lambda row: (-len(row["path"]), row.get("creation", "")))

    def header(self, url, *, exclude=()):
        return "; ".join(
            row["key"] + "=" + row["value"] for row in self.matching(url) if row["key"] not in exclude
        )

    def set(self, raw, url, now=None):
        parsed = urlsplit(url)
        host = (parsed.hostname or "").lower()
        path = parsed.path.rpartition("/")[0] or "/"
        if not (host == "dlut.edu.cn" or host.endswith(ORIGINS)) or "\r" in raw or "\n" in raw:
            return
        field, _, attributes = raw.partition(";")
        name, separator, value = field.strip().partition("=")
        if not separator or not COOKIE_KEY.fullmatch(name):
            return
        options = {}
        for section in attributes.split(";"):
            attribute, _, content = section.strip().partition("=")
            options[attribute.lower()] = content.strip()
        domain = options.get("domain", host).lower().lstrip(".")
        if not _domain(host, domain, "domain" not in options) or not (
            domain == "dlut.edu.cn" or domain.endswith(ORIGINS)
        ):
            return
        specified = options.get("path", "")
        path = specified if specified.startswith("/") else path
        secure = "secure" in options
        if name.startswith("__Secure-") and not (secure and parsed.scheme == "https"):
            return
        if name.startswith("__Host-") and not (
            secure and parsed.scheme == "https" and path == "/" and "domain" not in options
        ):
            return
        if value.startswith('"'):
            try:
                loaded = SimpleCookie()
                loaded.load(field)
                value = loaded[name].coded_value
            except (CookieError, KeyError):
                return
        when = now or datetime.now(UTC)
        expires = None
        try:
            if age := options.get("max-age"):
                expires = when + timedelta(seconds=int(age))
            elif stamp := options.get("expires"):
                expires = parsedate_to_datetime(stamp)
                if expires and expires.tzinfo is None:
                    expires = expires.replace(tzinfo=UTC)
        except (ValueError, OverflowError, TypeError):
            return
        key = (domain, path, name)
        if expires is not None and expires <= when:
            self._cookies.pop(key, None)
            return
        row = {
            "key": name,
            "value": value,
            "domain": domain,
            "path": path,
            "hostOnly": "domain" not in options,
            "creation": self._cookies.get(key, {}).get("creation", _timestamp(when)),
            "lastAccessed": _timestamp(when),
        }
        if expires is not None:
            row["expires"] = _timestamp(expires.astimezone(UTC))
        if secure:
            row["secure"] = True
        if "httponly" in options:
            row["httpOnly"] = True
        if options.get("samesite", "").lower() in ("strict", "lax", "none"):
            row["sameSite"] = options["samesite"].lower()
        self._cookies[key] = row

    def capture(self, response, url):
        for raw in response.headers.get_list("set-cookie"):
            self.set(raw, url)

    def expiry(self, url, *names):
        matches = [row for row in self.matching(url) if row["key"] in names]
        if not matches:
            return None
        expires = [value.timestamp() * 1000 for row in matches if (value := _date(row.get("expires")))]
        return min(expires, default=float("inf"))
