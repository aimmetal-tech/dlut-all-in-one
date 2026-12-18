import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const task = process.argv[2];
const research = ["retrieval", "replay", "proactive", "intent_eval", "baseline", "baseline_corpus"];
if (["migrate", "invite", ...research].includes(task) && existsSync(".env.local")) process.loadEnvFile(".env.local");
const python = resolve("backend/.venv",process.platform==="win32" ? "Scripts/python.exe" : "bin/python");

function run(...args) {
  const result = spawnSync(python, ["-m", ...args], {cwd:"backend",stdio:"inherit"});
  if (result.error) throw result.error;
  if (result.status!==0) process.exit(result.status??1);
}

if (task==="check") {
  run("ruff","check","app","tests","migrations","scripts");
  run("mypy","app");
} else if(task==="test") run("pytest","-q",...process.argv.slice(3));
else if (research.includes(task)) run("scripts." + task,...process.argv.slice(3));
else run("app.cli",task);
