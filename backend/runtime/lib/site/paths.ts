import { homedir } from "node:os";
import { join } from "node:path";

export const dataDir = join(process.env.LOCALAPPDATA || join(homedir(), ".local", "share"), "DLUT-DevZone-AIO");
