from typing import Any

from fastapi import Request, Response
from pydantic import BaseModel, ConfigDict

from app.core.errors import ApiResponse, ok
from app.integrations.runtime import invoke


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


Payload = ApiResponse[Any]


async def result(request: Request, response: Response, op: str, **kwargs):
    reply = await invoke(request, op, **kwargs)
    if isinstance(reply, Response):
        return reply
    data, headers = reply
    for key, value in headers.items():
        if key != "content-type":
            response.headers[key] = value
    return ok(data)
