import re
from typing import Any
from urllib.parse import parse_qs, urlencode, urljoin, urlsplit

import httpx
from bs4 import BeautifulSoup
from Crypto.Cipher import DES

from app.api.access import now_ms
from app.modules.campus.webvpn import origin_of

from .cookies import CookieJar
from .errors import AuthError

CAS_ORIGIN = "https://sso.dlut.edu.cn"
LOGIN = CAS_ORIGIN + "/cas/login"
PORTAL_ORIGIN = "https://portal.dlut.edu.cn"
SERVICE = PORTAL_ORIGIN + "/tp/index.html"
START = LOGIN + "?" + urlencode({"service": SERVICE})
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36"
)
TICKETS = ("CASTGC", "TGC")
RIGHT_PC1 = (
    62,
    54,
    46,
    38,
    30,
    22,
    14,
    6,
    61,
    53,
    45,
    37,
    29,
    21,
    13,
    5,
    60,
    52,
    44,
    36,
    28,
    20,
    12,
    4,
    27,
    19,
    11,
    3,
)


def _blocks(value):
    raw = value.encode("utf-16-be", errors="surrogatepass")
    return raw + bytes(-len(raw) % 8)


def str_enc(value: str, *words: str):
    data = _blocks(value)
    for word in words:
        blocks = _blocks(word)
        for offset in range(0, len(blocks), 8):
            # CAS reads the right half of PC-1 in column order. Restore standard DES positions.
            key = bytearray(8)
            for bit in range(56):
                source = 8 * (7 - bit % 8) + bit // 8
                dest = source if bit < 28 else RIGHT_PC1[bit - 28]
                value_bit = (blocks[offset + source // 8] >> (7 - source % 8)) & 1
                key[dest // 8] |= value_bit << (7 - dest % 8)
            data = bytes(DES.new(key, DES.MODE_ECB).encrypt(data))
    return data.hex().upper()


def password_fields(fields, username, password):
    return {
        **fields,
        "rsa": str_enc(username + password + fields["lt"], "1", "2", "3"),
        "ul": str(len(username.encode("utf-16-le", errors="surrogatepass")) // 2),
        "pl": str(len(password.encode("utf-16-le", errors="surrogatepass")) // 2),
        "sl": "0",
    }


def trusted_url(value, base, origin):
    target = urljoin(base, value)
    if "\\" in target or origin_of(target) != origin:
        raise AuthError("unavailable")
    return target


def parse_form(html, url, resend_at):
    soup = BeautifulSoup(html, "lxml")
    form = soup.select_one("form#loginForm[action]")
    if not form or not form.get("action"):
        raise AuthError("unavailable")
    action = trusted_url(str(form["action"]), url, CAS_ORIGIN)
    fields = {
        str(node["name"]): str(node.get("value", ""))
        for node in form.select('input[type="hidden"][name]')
    }
    device = form.select_one('[name="check_user_device"]')
    sms = form.select_one('[name="PM1"]')
    if not all(
        fields.get(field) for field in ("execution", "_eventId", "RelayState" if device or sms else "lt")
    ):
        raise AuthError("unavailable")
    if device or sms:
        challenge = {
            "action": action,
            "fields": {key: fields[key] for key in ("execution", "_eventId", "RelayState")},
        }
        if device:
            return {"stage": "device", **challenge}
        image = soup.select_one("#codeImage_mobile[src]")
        if not image or not image.get("src"):
            raise AuthError("captchaImage")
        return {
            "stage": "sms",
            **challenge,
            "resendAt": resend_at,
            "captcha": trusted_url(str(image["src"]), url, CAS_ORIGIN),
        }
    flow = {"stage": "credentials", "action": action, "fields": fields}
    account = form.select_one("#password_login_content")
    if account and account.select_one('input[name="code"]:not([type="hidden"])'):
        image = account.select_one("img#codeImage[src]")
        if not image or not image.get("src"):
            raise AuthError("captchaImage")
        flow["captcha"] = trusted_url(str(image["src"]), url, CAS_ORIGIN)
    if error := soup.select_one("#errormsg"):
        message = re.sub(r"\s+", "", error.get_text())
        if re.search(r"验证码(?:有误|错误|不正确|无效|不匹配|已失效|已过期)", message):
            flow["rejection"] = "captcha"
        elif re.search(r"(?:登录|验证|会话|页面)(?:已)?(?:过期|失效|超时)", message):
            flow["rejection"] = "restart"
        elif re.search(r"(?:密码|口令)(?:有误|错误|不正确|不匹配)(?:[，。！,!]|$)", message):
            flow["rejection"] = "credentials"
    return flow


def image_type(data):
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG"):
        return "image/png"
    return None


class CasClient:
    def __init__(self, transport: httpx.AsyncBaseTransport | None = None, jar: CookieJar | None = None):
        self.transport = transport
        self.jar = jar if jar is not None else CookieJar()

    async def _send(self, url, *, form=None, referer=None, image=False):
        headers = {
            "User-Agent": USER_AGENT,
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            "Accept": "image/jpeg,image/*" if image else "text/html,application/xhtml+xml,*/*;q=0.8",
        }
        if cookie := self.jar.header(url, exclude=() if origin_of(url) == CAS_ORIGIN else TICKETS):
            headers["Cookie"] = cookie
        if referer:
            headers["Referer"] = referer
        if form is not None:
            headers["Origin"] = CAS_ORIGIN
        async with httpx.AsyncClient(
            transport=self.transport, trust_env=False, timeout=15, follow_redirects=False
        ) as client:
            response = await client.request(
                "POST" if form is not None else "GET", url, headers=headers, data=form
            )
        self.jar.capture(response, url)
        return response

    async def authenticate(self, target=START, form=None, resend_at=0):
        url = trusted_url(target, LOGIN, CAS_ORIGIN)
        portal = False
        for _ in range(10):
            response = await self._send(url, form=form, referer=url if form is not None else None)
            location = response.headers.get("location")
            if response.is_redirect and location:
                next_url = urlsplit(urljoin(url, location))
                if (
                    not portal
                    and origin_of(next_url.geturl()) == PORTAL_ORIGIN
                    and next_url.path == urlsplit(SERVICE).path
                    and parse_qs(next_url.query).get("ticket")
                ):
                    portal = True
                url = trusted_url(location, url, PORTAL_ORIGIN if portal else CAS_ORIGIN)
                form = None
                continue
            if not response.is_success:
                raise AuthError("unavailable", unavailable=response.status_code >= 500)
            if not portal:
                return parse_form(response.text, url, resend_at)
            if not self.has_cookies():
                raise AuthError("unavailable")
            flow: dict[str, Any] = {"stage": "saved"}
            expiry = self.ticket_expiry()
            if expiry is not None:
                now = now_ms()
                flow["refreshAt"] = now + (
                    7_200_000 if expiry == float("inf") else int(max(0, expiry - now) / 2)
                )
            return flow
        raise AuthError("unavailable")

    def has_cookies(self):
        return bool(self.jar.matching(LOGIN) or self.jar.matching(SERVICE))

    def ticket_expiry(self):
        return self.jar.expiry(LOGIN, *TICKETS)

    async def captcha(self, flow):
        if not flow.get("captcha"):
            raise AuthError("restart")
        url = trusted_url(flow["captcha"], LOGIN, CAS_ORIGIN)
        response = await self._send(url, referer=flow["action"], image=True)
        if not response.is_success or image_type(response.content) is None:
            raise AuthError("captchaImage")
        return response.content

    async def send_sms(self, flow, code):
        url = (
            urljoin(trusted_url(flow["action"], LOGIN, CAS_ORIGIN), "recheckcode")
            + "?"
            + urlencode({"code": code})
        )
        response = await self._send(url, referer=flow["action"])
        status = next(
            (
                value.partition(";")[0].partition("=")[2]
                for value in response.headers.get_list("set-cookie")
                if value.startswith("recheck_mobile_error_info=")
            ),
            "",
        )
        if not response.is_success or status != "success":
            raise AuthError(
                {
                    "img_code_error": "smsCaptcha",
                    "error1": "smsFrequent",
                    "error2": "smsLimit",
                    "user_not_exist": "smsUnbound",
                }.get(status, "smsFailed")
            )
