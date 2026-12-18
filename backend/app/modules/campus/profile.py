from .cache import CachedRead
from .connection import CampusError, _json

PROFILE = "/student/ws/student/home-page/students"


async def _load(client, path):
    response, _ = await client.get(path, True)
    result = _json(response)
    records = result.get("cultivateTypeList")
    account = result.get("person")
    student = records[0] if isinstance(records, list) and records else None
    name = account.get("name") if isinstance(account, dict) else None
    number = student.get("code") if isinstance(student, dict) else None
    if (
        not isinstance(name, str)
        or not name.strip()
        or not isinstance(number, str)
        or not number.strip()
    ):
        raise CampusError("教务未返回完整的学生姓名和学号。")
    return {"name": name.strip(), "studentNumber": number.strip()}


read_profile = CachedRead(1800, 1, _load)
