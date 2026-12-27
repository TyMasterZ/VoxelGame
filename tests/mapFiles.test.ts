import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MapFiles } from "../config/mapFiles";
import type { MapBox, MapNote } from "../src/world/testMap";

const cube = (block: string, x: number): MapBox => [`base:${block}`, [x, 25, 0], [x, 25, 0]];
const note: MapNote = { id: "n", from: [0, 25, 0], to: [0, 25, 0], text: "note privée" };
const map = (boxes: MapBox[], notes: MapNote[] = []) => ({ version: 1 as const, boxes, notes });

describe("carte officielle et brouillon", () => {
  let dir = "";
  let paths = { official: "", draft: "", base: "" };
  let files: MapFiles;
  const official = () => readFileSync(paths.official, "utf8");
  const setOfficial = (boxes: MapBox[]) => writeFileSync(paths.official, JSON.stringify({ version: 1, boxes }));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agaf-carte-"));
    paths = { official: join(dir, "testMap.json"), draft: join(dir, "local", "carte.json"), base: join(dir, "local", "base.json") };
    files = new MapFiles(paths);
    setOfficial([cube("stone", 1)]);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("après un clone : la carte officielle est chargée, sans créer de brouillon", () => {
    expect(files.read().map).toEqual(map([cube("stone", 1)]));
    expect(existsSync(paths.draft)).toBe(false);
  });

  it("modifier n'écrit que le brouillon ; une version dépassée est refusée", () => {
    const before = official();
    const { rev } = files.read();
    expect(files.save(rev, map([cube("stone", 1), cube("wood", 2)], [note]))).not.toBeNull();
    expect(official()).toBe(before);
    expect(files.read().map.notes).toEqual([note]);
    expect(files.save(rev, map([]))).toBeNull();
    expect(files.validate(rev, null)).toBeNull();
  });

  it("valider met la carte officielle à jour, sans les notes, et garde le brouillon", () => {
    files.save(files.read().rev, map([cube("wood", 2)], [note]));
    files.validate(files.read().rev, null);
    expect(JSON.parse(official())).toEqual({ version: 1, boxes: [cube("wood", 2)] });
    expect(files.read().map).toEqual(map([cube("wood", 2)], [note]));
  });

  it("valider une zone laisse le reste en brouillon", () => {
    files.save(files.read().rev, map([cube("wood", 2), cube("sand", 5)]));
    files.validate(files.read().rev, [[4, 0, -1], [6, 50, 1]]);
    expect(JSON.parse(official()).boxes).toEqual([cube("stone", 1), cube("sand", 5)]);
    expect(files.read().map.boxes).toEqual([cube("wood", 2), cube("sand", 5)]);
  });

  it("git pull : les nouveautés officielles arrivent dans le brouillon sans écraser ses modifications", () => {
    setOfficial([cube("stone", 1), cube("stone", 2), cube("stone", 3)]);
    files.save(files.read().rev, map([cube("stone", 1), cube("wood", 2), cube("stone", 3), cube("sand", 9)], [note]));
    setOfficial([cube("snow", 2), cube("stone", 3), cube("dirt", 7)]); // 1 retiré, 2 changé, 7 ajouté
    const { map: merged } = files.read();
    expect(merged.boxes).toEqual([cube("wood", 2), cube("stone", 3), cube("dirt", 7), cube("sand", 9)]);
    expect(merged.notes).toEqual([note]);
    expect(files.read().map).toEqual(merged);
  });
});

describe("dépôt", () => {
  it("la carte officielle ne contient aucune note et le brouillon est ignoré par git", () => {
    expect(JSON.parse(readFileSync("src/world/testMap.json", "utf8"))).not.toHaveProperty("notes");
    expect(readFileSync(".gitignore", "utf8").split(/\r?\n/)).toContain("/local/");
  });
});
