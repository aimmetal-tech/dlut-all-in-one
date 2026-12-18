from typing import Any

from pydantic import BaseModel, ConfigDict

from app.core.errors import ApiResponse


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


Payload = ApiResponse[Any]
