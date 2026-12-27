import { describe, expect, it } from "vitest";
import { faceHit, MapModel, rotateClip } from "../src/editor/model";
import { createDefaultRegistry } from "../src/world/blocks";
import { createTerrain } from "../src/world/terrain";
import { cellKey, cellsToBoxes, emptyMap, formatTestMap, parseTestMap, type TestMap } from "../src/world/testMap";
import { World } from "../src/world/world";

function makeWorld(map?: TestMap) {
  const registry = createDefaultRegistry();
  const { generate, topology } = createTerrain({ seed: 1, profile: { kind: "test", faceChunks: 32 }, ores: [], ...(map ? { map } : {}) }, registry);
  const world = new World(registry, generate);
  world.topology = topology;
  return { world, c: topology.half };
}
function make() {
  const { world, c } = makeWorld();
  const id = (n: string) => world.registry.require(`base:${n}`);
  return { model: new MapModel(world, c, c), id };
}
const map = (boxes: TestMap["boxes"], notes: TestMap["notes"] = []): TestMap => ({ version: 1, boxes, notes });

describe("format de la carte de test", () => {
  it("aller-retour texte, bornes remises dans l'ordre", () => {
    const m = parseTestMap({ version: 1, boxes: [["base:stone", [3, 30, 3], [1, 25, 1]]], notes: [{ id: "a", from: [0, 25, 0], text: "ici" }] });
    expect(m.boxes[0]).toEqual(["base:stone", [1, 25, 1], [3, 30, 3]]);
    expect(m.notes[0]!.to).toEqual([0, 25, 0]);
    expect(parseTestMap(JSON.parse(formatTestMap(m)))).toEqual(m);
  });

  it("refuse les cartes invalides", () => {
    for (const boxes of [[["base:stone", [0, 0, 0]]], [["base:stone", [0, 0, 0.5], [0, 0, 1]]], [["base:stone", [0, 0, 0], [999, 0, 0]]], [["base:stone", [-255, -255, -255], [255, 255, 255]]]]) expect(() => parseTestMap({ version: 1, boxes })).toThrow();
    expect(() => parseTestMap(null)).toThrow();
  });

  it("regroupe un pavé en une seule boîte, sans mélanger les blocs", () => {
    const cells = new Map<number, string>();
    for (let y = 0; y < 3; y++) for (let z = 0; z < 4; z++) for (let x = -2; x < 3; x++) cells.set(cellKey(x, y, z), "a");
    expect(cellsToBoxes(cells)).toEqual([["a", [-2, 0, 0], [2, 2, 3]]]);
    cells.set(cellKey(0, 1, 1), "b");
    const boxes = cellsToBoxes(cells);
    expect(boxes.filter((b) => b[0] === "b")).toEqual([["b", [0, 1, 1], [0, 1, 1]]]);
    expect(boxes.reduce((n, [, a, b]) => n + (b[0] - a[0] + 1) * (b[1] - a[1] + 1) * (b[2] - a[2] + 1), 0)).toBe(60);
  });

  it("le jeu génère la carte exportée à l'identique, y compris à cheval sur des chunks", () => {
    const { model, id } = make();
    model.fill({ from: [-20, 20, -20], to: [-10, 40, -5] }, id("stone"));
    model.fill({ from: [-18, 24, -18], to: [-12, 38, -7] }, 0);
    const { world, c } = makeWorld(model.export());
    for (let y = 18; y <= 42; y++) for (let z = -22; z <= -3; z++) for (let x = -22; x <= -8; x++) expect(world.getBlock(x + c, y, z + c)).toBe(model.get(x, y, z));
  });
});

describe("éditeur de carte", () => {
  it("face de la sélection visée par un rayon", () => {
    const box = { from: [0, 0, 0], to: [3, 1, 3] } as Parameters<typeof faceHit>[0];
    expect(faceHit(box, [2, 10, 2], [0, -1, 0])).toEqual({ axis: 1, sign: 1, distance: 8 });
    expect(faceHit(box, [-5, 1, 2], [1, 0, 0])).toEqual({ axis: 0, sign: -1, distance: 5 });
    expect(faceHit(box, [2, 1, 9], [0, 0, -1])).toEqual({ axis: 2, sign: 1, distance: 5 });
    expect(faceHit(box, [2, 10, 9], [0, -1, 0])).toBeNull(); // à côté
    expect(faceHit(box, [2, 10, 2], [0, 1, 0])).toBeNull(); // derrière nous
    expect(faceHit(box, [2, 1, 2], [0, 1, 0])).toBeNull(); // depuis l'intérieur
  });

  it("annuler et rétablir ; revenir au terrain d'origine ne laisse rien dans la carte", () => {
    const { model, id } = make();
    expect(model.fill({ from: [30, 24, -30], to: [31, 25, -30] }, id("sand"))).toBe(4);
    model.undo();
    expect(model.export().boxes).toEqual([]);
    expect(model.get(30, 24, -30)).toBe(id("grass"));
    model.redo();
    expect(model.export().boxes).toEqual([["base:sand", [30, 24, -30], [31, 25, -30]]]);
  });

  it("murs et remplacement", () => {
    const { model, id } = make();
    expect(model.walls({ from: [30, 25, -30], to: [34, 26, -26] }, id("wood"))).toBe(32);
    expect(model.replace({ from: [30, 25, -30], to: [34, 26, -26] }, id("stone"))).toBe(32);
    expect(model.get(32, 25, -28)).toBe(0);
  });

  it("copie, rotation, collage : l'air copié n'efface rien", () => {
    const { model, id } = make();
    model.fill({ from: [30, 25, -30], to: [32, 25, -30] }, id("wood"));
    const clip = rotateClip(model.copy({ from: [30, 25, -30], to: [32, 26, -30] }));
    expect(clip.size).toEqual([1, 2, 3]);
    model.fill({ from: [40, 26, -30], to: [40, 26, -30] }, id("sand"));
    model.paste(clip, [40, 25, -30]);
    expect([-30, -29, -28].map((z) => model.get(40, 25, z))).toEqual(Array(3).fill(id("wood")));
    expect(model.get(40, 26, -30)).toBe(id("sand"));
  });

  it("déplacer une sélection à travers le sol le laisse intact derrière elle", () => {
    const { model, id } = make();
    model.fill({ from: [30, 25, -30], to: [31, 25, -30] }, id("wood"));
    let box = { from: [30, 25, -30], to: [31, 25, -30] } as Parameters<MapModel["move"]>[0];
    for (const d of [[0, -1, 0], [1, 0, 0], [0, 1, 0]] as const) box = model.move(box, [...d])!;
    expect(model.export().boxes).toEqual([["base:wood", [31, 25, -30], [32, 25, -30]]]);
    for (let i = 0; i < 3; i++) model.undo();
    expect(model.export().boxes).toEqual([["base:wood", [30, 25, -30], [31, 25, -30]]]);
  });

  it("fusion : le changement du fichier s'ajoute au travail local et s'annule en une fois", () => {
    const { model, id } = make();
    model.merge(map([["base:sand", [30, 25, 30], [30, 25, 30]]]));
    model.fill({ from: [50, 25, 30], to: [50, 25, 30] }, id("wood")); // pas encore enregistré
    model.merge(map([["base:stone", [40, 25, 30], [42, 25, 30]]], [{ id: "n", from: [0, 25, 0], to: [0, 25, 0], text: "t", reply: "r" }]));
    expect(model.get(30, 25, 30)).toBe(0);
    expect(model.get(41, 25, 30)).toBe(id("stone"));
    expect(model.get(50, 25, 30)).toBe(id("wood"));
    expect(model.notes[0]!.reply).toBe("r");
    model.undo();
    expect(model.export().boxes.map((b) => b[0]).sort()).toEqual(["base:sand", "base:wood"]);
  });

  it("fusion : un bloc inconnu est conservé, une boîte égale au terrain ne crée pas de changement", () => {
    const { model } = make();
    expect(model.merge(map([["mod:rubis", [1, 30, 1], [1, 30, 1]], ["base:grass", [50, 24, 50], [51, 24, 50]]]))).toBe(0);
    expect(model.export().boxes).toEqual([["mod:rubis", [1, 30, 1], [1, 30, 1]]]);
    expect(model.merge(emptyMap())).toBe(0);
    expect(model.export().boxes).toEqual([]);
  });
});
