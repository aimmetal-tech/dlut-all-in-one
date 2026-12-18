import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const python = resolve("backend/.venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const result = spawnSync(python, ["-m", "scripts.test_suite", ...process.argv.slice(2)], { cwd: "backend", stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
