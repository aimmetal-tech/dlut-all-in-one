from fastapi import APIRouter, Request, Response

from app.api.access import CurrentUser, site_active
from app.api.models import Input
from app.core.errors import ApiResponse, ok

from . import schemas
from .service import campus_view, prepare_view

router = APIRouter(prefix="/campus", tags=["校内服务"])


class Favorite(Input):
    favorite: bool


@router.get("/network")
async def network(request: Request, user: CurrentUser) -> ApiResponse[schemas.Network]:
    return ok({"webvpn": await request.app.state.campus_network.off_campus()})


def view(name: str, model):
    async def read(request: Request, response: Response, user: CurrentUser):
        data, version = await campus_view(request, user.id, name, lambda: site_active(request, user.id))
        if name == "profile" and version:
            response.headers["X-Account-Version"] = version
        return ok(prepare_view(name, data))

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
async def icon(request: Request, user: CurrentUser, app_id: str):
    (content, media), _ = await campus_view(request, user.id, "affairs-icon", lambda: site_active(request, user.id), aid=app_id)
    return Response(content=content, media_type=media)


@router.patch("/affairs-apps/{app_id}")
async def favorite(
    request: Request, user: CurrentUser, app_id: str, body: Favorite
) -> ApiResponse[schemas.AffairsApps]:
    data, _ = await campus_view(request, user.id, "affairs-apps", lambda: site_active(request, user.id), aid=app_id, write=body.favorite)
    return ok(data)
