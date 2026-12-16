import { cachedRead } from "./cache.ts";
import { CampusError, type SchoolConnection } from "./connection.ts";
import type { StudentProfile } from "./types.ts";

const profilePath = "/student/ws/student/home-page/students";
const readProfile = cachedRead<StudentProfile>(30 * 60_000, 1, async (client, path) => {
  const { response } = await client.get(path, true);
  const data = await response.json();
  const name = data?.person?.name;
  const studentNumber = data?.cultivateTypeList?.[0]?.code;
  if (typeof name !== "string" || !name.trim() || typeof studentNumber !== "string" || !studentNumber.trim()) {
    throw new CampusError("教务未返回完整的学生姓名和学号。");
  }
  return { name: name.trim(), studentNumber: studentNumber.trim() };
});

export function getStudentProfile(client: SchoolConnection, refresh = false) {
  return readProfile(client, profilePath, refresh);
}

export function peekStudentProfile(client: SchoolConnection) {
  return readProfile.peek(client, profilePath);
}
