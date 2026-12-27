// PreToolUse (Bash, PowerShell) : avant un `git commit`, exige que le typecheck et les tests passent. Bloque le commit sinon.
import { spawnSync } from "node:child_process";

let input = "";
for await (const chunk of process.stdin) input += chunk;
let command = "";
try {
  command = JSON.parse(input)?.tool_input?.command ?? "";
} catch {
  process.exit(0);
}
if (!/\bgit\s+(-\S+\s+)*commit\b/.test(command)) process.exit(0);

// Lettre de lecteur en majuscule : avec « d:\… » Vitest charge deux copies de lui-même (erreur « reading 'config' »).
const cwd = (process.env.CLAUDE_PROJECT_DIR ?? process.cwd()).replace(/^[a-z]:/, (d) => d.toUpperCase());
for (const [label, args] of [
  ["typecheck", ["run", "typecheck"]],
  ["tests", ["test"]],
]) {
  const r = spawnSync(`npm ${args.join(" ")}`, { cwd, encoding: "utf8", shell: true });
  if (r.status !== 0) {
    const out = (r.stdout + r.stderr).trim().split("\n").slice(-30).join("\n");
    process.stderr.write(`Commit bloqué : ${label} en échec.\n${out}\n`);
    process.exit(2);
  }
}
