import { readFileSync, readdirSync } from "node:fs";

const dir = new URL("../../mods/example/", import.meta.url);

/** Fichiers du mod exemple tels qu'importés depuis un dossier (textes + PNG en base64). */
export function exampleModFiles(): Map<string, string> {
  const files = new Map<string, string>();
  for (const n of ["mod.json", "blocks.json", "worldgen.json", "main.js"]) files.set(`example/${n}`, readFileSync(new URL(n, dir), "utf8"));
  for (const n of readdirSync(new URL("textures/", dir))) files.set(`example/textures/${n}`, readFileSync(new URL(`textures/${n}`, dir)).toString("base64"));
  return files;
}
