import { localSession } from "@/lib/auth/http";
import { createDoorHandler } from "@/lib/doors/handler";
import { withDoorPanel } from "@/lib/doors/platform";

export const runtime = "nodejs";

const handle = createDoorHandler(() => localSession.schoolSession(), withDoorPanel);

export { handle as GET, handle as POST, handle as PATCH };
