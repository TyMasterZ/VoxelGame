// PostToolUse (Edit|Write) : lance `tsc --noEmit` après la modification d'un fichier TypeScript et renvoie les erreurs à Claude.
// N'empêche rien : pendant un remaniement sur plusieurs fichiers, des erreurs transitoires sont normales.
import { spawnSync } from "node:child_process";

let input = "";
for await (const chunk of process.stdin) input += chunk;
let file = "";
try {
  file = JSON.parse(input)?.tool_input?.file_path ?? "";
} catch {
  process.exit(0);
}
if (!/\.(ts|tsx)$/.test(file) || file.includes("node_modules")) process.exit(0);

const r = spawnSync("npx tsc --noEmit", { cwd: process.env.CLAUDE_PROJECT_DIR ?? process.cwd(), encoding: "utf8", shell: true });
if (r.status !== 0) {
  process.stderr.write(`Erreurs TypeScript après la modification de ${file} :\n${(r.stdout + r.stderr).trim().split("\n").slice(0, 25).join("\n")}\n`);
  process.exit(2);
}
