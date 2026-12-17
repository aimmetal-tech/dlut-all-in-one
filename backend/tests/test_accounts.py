import os
import secrets
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from app.db.migrate import migrate
from app.main import create_app
from app.modules.site.service import Accounts


@pytest.fixture(scope="module")
def client(tmp_path_factory):
    os.environ["LOCALAPPDATA"] = str(tmp_path_factory.mktemp("accounts"))
    url = os.environ["TEST_DATABASE_URL"]
    migrate(url)
    migrate(url)
    with TestClient(
        create_app(url), base_url="http://127.0.0.1:3000", headers={"origin": "http://127.0.0.1:3000"}
    ) as c:
        yield c


def test_health(client):
    assert client.get("/api/health").text == '{"ok":true}'
    assert len(client.app.state.db.models) == 33
    for url, code in [("/api/v1/site/session", 110001), ("/api/v1/unknown", 100003)]:
        response = client.get(url)
        assert response.json()["errcode"] == code
        assert response.json()["data"] is None
    assert (
        client.get("/api/v1/site/session", headers={"origin": "http://localhost:8000"}).status_code
        == 403
    )
    result = client.post("/api/v1/site/session", json={"password": "confidential"})
    assert result.status_code == 422 and "confidential" not in result.text


def test_registration_and_sessions(client):
    accounts: Accounts = client.app.state.accounts
    invite = client.portal.call(accounts.issue)
    pwd = secrets.token_urlsafe(16)
    login = {"username": "admin-test", "password": pwd}
    r = client.post("/api/v1/site/registrations", json={**login, "invite": invite})
    assert r.status_code == 201, r.text
    assert r.json() == {"errcode": 0, "errmsg": "success", "data": None}
    assert "httponly" in r.headers["set-cookie"].lower()
    assert client.get("/api/v1/site/session").json()["data"]["admin"] is True
    assert client.get("/api/v1/site/session", headers={"x-site-user": "stale"}).status_code == 401
    code = client.post("/api/v1/admin/invites").json()["data"]["code"]
    assert client.delete("/api/v1/site/session").status_code == 200
    assert client.post("/api/v1/site/session", json=login).status_code == 200
    assert client.delete("/api/v1/site/session").status_code == 200

    def register(i):
        return client.portal.call(accounts.register, f"user{i}", pwd, code)

    with ThreadPoolExecutor(2) as pool:
        futures = [pool.submit(register, i) for i in range(2)]
    assert sum(f.exception() is None for f in futures) == 1
    assert next(f.exception() for f in futures if f.exception()).code.name == "INVITE_INVALID"
