from urllib.parse import urlencode

from fastapi import APIRouter, Depends, Request, Response

from app.api.access import authenticated
from app.api.adapters import Input, result
from app.core.errors import ApiResponse

from . import schemas
from .service import prepare_view

router = APIRouter(prefix="/campus", tags=["校内服务"], dependencies=[Depends(authenticated)])


class Favorite(Input):
    favorite: bool


@router.get("/network")
async def network(request: Request, response: Response) -> ApiResponse[schemas.Network]:
    return await result(request, response, "network")


def view(name: str, model):
    async def read(request: Request, response: Response):
        reply = await result(request, response, "campus", args={"view": name}, query=request.url.query)
        reply.data = prepare_view(name, reply.data)
        return reply

    router.add_api_route(
        "/" + name,
        read,
        methods=["GET"],
        response_model=ApiResponse[model],
        name="read_" + name.replace("-", "_"),
    )


view("profile", schemas.StudentProfile)
view("courses", schemas.CoursePage)
view("course-table", schemas.Timetable)
view("program", schemas.Program)
view("affairs", schemas.Affairs)
view("affairs-apps", schemas.AffairsApps)


@router.get(
    "/affairs-apps/{app_id}/icon",
    response_class=Response,
    responses={200: {"content": {"image/png": {}, "image/jpeg": {}}}},
)
async def icon(request: Request, response: Response, app_id: str):
    return await result(
        request, response, "campus", args={"view": "affairs-icon"}, query=urlencode({"id": app_id})
    )


@router.patch("/affairs-apps/{app_id}")
async def favorite(
    request: Request, response: Response, app_id: str, body: Favorite
) -> ApiResponse[schemas.AffairsApps]:
    return await result(
        request,
        response,
        "campus",
        method="PATCH",
        args={"view": "affairs-apps"},
        body={"id": app_id, "favorite": body.favorite},
    )
