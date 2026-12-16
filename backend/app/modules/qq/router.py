import os
import secrets

from fastapi import APIRouter, Request
from starlette.responses import JSONResponse

router = APIRouter(prefix="/api/internal/qq", include_in_schema=False)


def configured():
    key = os.getenv("DLUT_QQ_TOKEN")
    return bool(key and key not in (os.getenv("LLM_API_KEY"), os.getenv("EMBEDDING_API_KEY")))


@router.post("/{name}")
async def bot(request: Request, name: str):
    auth = request.headers.get("authorization", "")
    if not configured() or not secrets.compare_digest(
        auth.encode(), ("Bearer " + os.environ["DLUT_QQ_TOKEN"]).encode()
    ):
        return JSONResponse(None, 401)
    if (
        "origin" in request.headers
        or name not in {"bind", "chat", "outbox", "receipts"}
        or request.headers.get("content-type", "").partition(";")[0] != "application/json"
    ):
        return JSONResponse(None, 400)
    try:
        body = await request.json()
    except ValueError:
        return JSONResponse(None, 400)
    frames = request.app.state.runtime.frames(
        "qq",
        method="POST",
        args={"name": name},
        body=body,
        headers={"authorization": auth, "content-type": "application/json"},
    )
    try:
        first = await anext(frames)
        return JSONResponse(first["data"], first["status"])
    finally:
        await frames.aclose()
