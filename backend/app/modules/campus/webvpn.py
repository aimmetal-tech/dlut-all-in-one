from urllib.parse import urlsplit, urlunsplit

ORIGIN = "https://webvpn.dlut.edu.cn"
LOGIN = ORIGIN + "/login?cas_login=true"

PREFIXES = {
    "http://dutxg.dlut.edu.cn": "/http/57787a7876706e323032336b657940247c0d1600fb4d9742bf58b43d95aecb24e3",
    "http://jxgl.dlut.edu.cn": "/http/57787a7876706e323032336b6579402472000514b2079f5bbe02ff3c84f58629",
    "http://menjin.dlut.edu.cn": "/http/57787a7876706e323032336b65794024751d0c12f50ddd4aa659ee7694bf90698d72",
    "http://syyr.dlut.edu.cn": "/http/57787a7876706e323032336b657940246b011b0ab2079f5bbe02ff3c84f58629",
    "https://ehall.dlut.edu.cn": "/https/57787a7876706e323032336b657940247d100314f04d9742bf58b43d95aecb24c1",
    "https://portal.dlut.edu.cn": "/https/57787a7876706e323032336b657940246817100cfd0fdd4aa659ee7694bf9069de28",
    "https://sso.dlut.edu.cn": "/https/57787a7876706e323032336b657940246b0b0d56f80f865ae449fe2ddfb88b",
}


def origin_of(value: str):
    try:
        url = urlsplit(value)
        if (
            url.scheme not in {"http", "https"}
            or not url.hostname
            or url.username is not None
            or url.password is not None
        ):
            return None
        port = url.port
        suffix = "" if port in (None, 443 if url.scheme == "https" else 80) else f":{port}"
        return f"{url.scheme}://{url.hostname}{suffix}"
    except ValueError:
        return None


def webvpn_url(value: str):
    origin = origin_of(value)
    prefix = PREFIXES.get(origin) if origin else None
    if not prefix:
        return value
    url = urlsplit(value)
    return urlunsplit(
        ("https", "webvpn.dlut.edu.cn", prefix + (url.path or "/"), url.query, url.fragment)
    )


def original_url(value: str):
    if origin_of(value) != ORIGIN:
        return value
    url = urlsplit(value)
    path = url.path
    if path.startswith("/http-80/"):
        path = "/http/" + path.removeprefix("/http-80/")
    elif path.startswith("/https-443/"):
        path = "/https/" + path.removeprefix("/https-443/")
    for origin, prefix in PREFIXES.items():
        if path == prefix or path.startswith(prefix + "/"):
            base = urlsplit(origin)
            return urlunsplit(
                (base.scheme, base.netloc, path[len(prefix) :] or "/", url.query, url.fragment)
            )
    return value
