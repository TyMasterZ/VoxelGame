import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { MAX_TEXTURE_BYTES } from "../src/modding/api";
import { ModManager } from "../src/modding/manager";
import { MemoryModStorage } from "../src/modding/storage";
import { contentHash, normalizeFiles, parseModPackage, validatePng } from "../src/modding/package";
import { MIN_ATLAS_COLS as ATLAS_COLS, TILE_SIZE, atlasCols, atlasRows, tileUv } from "../src/world/atlasLayout";
import { BASE_TEXTURES, BlockRegistry, createDefaultRegistry } from "../src/world/blocks";
import { meshChunk } from "../src/world/mesher";
import { World } from "../src/world/world";
import { exampleModFiles } from "./helpers/example";
import { evalModule, fakeWorkers } from "./helpers/fakeWorkers";

const png = (name: string) => readFileSync(new URL(`../src/assets/textures/${name}.png`, import.meta.url)).toString("base64");
const manifest = JSON.stringify({ id: "tex", name: "Tex", version: "1.0.0", apiVersion: 1 });
const blocks = (...b: object[]) => JSON.stringify({ blocks: b });
const parse = (entries: Record<string, string>) => parseModPackage(new Map(Object.entries(entries)));
const failure = (entries: Record<string, string>) => {
  const r = parse(entries);
  if (r.ok) throw new Error("devrait échouer");
  return r.error;
};

/** PNG valide dont on réécrit les dimensions de l'en-tête (le CRC n'est pas vérifié ici). */
function withSize(base64: string, w: number, h: number): string {
  const b = Buffer.from(base64, "base64");
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b.toString("base64");
}

describe("registre de textures", () => {
  test("les blocs de base utilisent leurs textures PNG, la tuile 0 reste blanche", () => {
    const r = createDefaultRegistry();
    expect(r.textureNames[0]).toBe("base:white");
    expect(r.textureNames.slice(1)).toEqual(BASE_TEXTURES.map((t) => `base:${t}`));
    const grass = r.tilesOf(r.require("base:grass"));
    expect(new Set([grass.top, grass.side, grass.bottom]).size).toBe(3);
    expect(grass.bottom).toBe(r.tilesOf(r.require("base:dirt")).top); // dessous = terre
    expect(r.tilesOf(0)).toEqual({ top: 0, side: 0, bottom: 0 }); // air
  });

  test("un bloc sans texture utilise la tuile 0 ; texture inconnue ou en double refusée", () => {
    const r = new BlockRegistry();
    const id = r.register({ name: "t:plain", solid: true, transparent: false, top: 1, side: 1, bottom: 1 });
    expect(r.tilesOf(id)).toEqual({ top: 0, side: 0, bottom: 0 });
    expect(() => r.register({ name: "t:x", solid: true, transparent: false, top: 1, side: 1, bottom: 1, textures: { top: "t:absente" } })).toThrow(/Texture inconnue/);
    r.declareTexture("t:a");
    expect(() => r.declareTexture("t:a")).toThrow(/déjà déclarée/);
    expect(r.tilesOf(r.register({ name: "t:y", solid: true, transparent: false, top: 1, side: 1, bottom: 1, textures: { side: "t:a" } }))).toEqual({ top: 0, side: 1, bottom: 0 });
  });
});

describe("disposition de l'atlas", () => {
  test("les UV d'une tuile restent dans sa case, v étant inversé (ligne 0 en haut)", () => {
    const cols = atlasCols(40);
    const rows = atlasRows(40);
    expect(cols).toBe(ATLAS_COLS);
    expect(rows).toBe(3);
    for (const tile of [0, 5, 17, 39]) {
      const col = tile % ATLAS_COLS;
      const row = Math.floor(tile / ATLAS_COLS);
      for (const [fu, fv] of [[0, 0], [1, 0], [1, 1], [0, 1]] as const) {
        const [u, v] = tileUv(tile, cols, rows, fu, fv);
        expect(u).toBeGreaterThan(col / ATLAS_COLS);
        expect(u).toBeLessThan((col + 1) / ATLAS_COLS);
        expect(v).toBeGreaterThan(1 - (row + 1) / rows);
        expect(v).toBeLessThan(1 - row / rows);
      }
    }
    // le haut de la face (fv = 1) est plus haut dans l'atlas (v plus grand) que le bas
    expect(tileUv(0, cols, rows, 0, 1)[1]).toBeGreaterThan(tileUv(0, cols, rows, 0, 0)[1]);
    expect(TILE_SIZE).toBe(16);
  });
});

describe("mesher : UV et teintes", () => {
  function single(name: string) {
    const registry = createDefaultRegistry();
    const world = new World(registry, () => {});
    world.setBlock(4, 10, 4, registry.require(name));
    return { registry, mesh: meshChunk(world, world.getChunk(0, 0, 0)) };
  }

  test("4 UV par face, toutes dans [0,1]", () => {
    const { mesh } = single("base:stone");
    expect(mesh.uvs.length).toBe((mesh.positions.length / 3) * 2);
    expect(mesh.faceCount).toBe(6);
    for (const v of mesh.uvs) expect(v >= 0 && v <= 1).toBe(true);
  });

  test("l'herbe : dessus, côtés et dessous pointent trois tuiles différentes ; la teinte reste neutre", () => {
    const { registry, mesh } = single("base:grass");
    const tiles = registry.tilesOf(registry.require("base:grass"));
    const rows = atlasRows(registry.textureCount);
    const seen = new Map<number, Set<number>>(); // normale y → tuiles vues
    for (let vtx = 0; vtx < mesh.positions.length / 3; vtx++) {
      const ny = mesh.normals[vtx * 3 + 1]!;
      const dir = ny > 0 ? 1 : ny < 0 ? -1 : 0;
      const u = mesh.uvs[vtx * 2]!;
      const v = mesh.uvs[vtx * 2 + 1]!;
      const col = Math.floor(u * ATLAS_COLS);
      const row = Math.floor((1 - v) * rows);
      (seen.get(dir) ?? seen.set(dir, new Set()).get(dir)!).add(row * ATLAS_COLS + col);
      // face texturée : couleur de sommet grise (r = g = b), pas la couleur du bloc
      expect(mesh.colors[vtx * 3]).toBeCloseTo(mesh.colors[vtx * 3 + 1]!, 6);
      expect(mesh.colors[vtx * 3]).toBeCloseTo(mesh.colors[vtx * 3 + 2]!, 6);
    }
    expect([...seen.get(1)!]).toEqual([tiles.top]);
    expect([...seen.get(0)!]).toEqual([tiles.side]);
    expect([...seen.get(-1)!]).toEqual([tiles.bottom]);
  });

  test("une face sans texture garde sa couleur sur la tuile blanche", () => {
    const registry = createDefaultRegistry();
    const id = registry.register({ name: "t:rouge", solid: true, transparent: false, top: 0xff0000, side: 0xff0000, bottom: 0xff0000 });
    const world = new World(registry, () => {});
    world.setBlock(4, 10, 4, id);
    const mesh = meshChunk(world, world.getChunk(0, 0, 0));
    expect(mesh.colors[0]).toBeGreaterThan(0.3);
    expect(mesh.colors[1]).toBe(0);
    expect(mesh.uvs[0]! < 1 / ATLAS_COLS).toBe(true); // tuile 0 : première case, en haut à gauche
  });
});

describe("textures de mods : validation", () => {
  test("PNG valide : lu, haché, listé dans le paquet", () => {
    const r = parse({ "mod.json": manifest, "blocks.json": blocks({ name: "pierre", texture: "stone" }), "textures/stone.png": png("stone") });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect([...r.pkg.textures.keys()]).toEqual(["stone"]);
    expect(r.pkg.files["textures/stone.png"]).toBe(png("stone"));
    expect(r.pkg.blocks[0]).toMatchObject({ top: 0xffffff, textures: { top: "stone", side: "stone", bottom: "stone" } });
  });

  test("le hash change avec la texture et ne dépend pas de l'ordre des fichiers", () => {
    const a = parse({ "mod.json": manifest, "textures/a.png": png("dirt"), "textures/b.png": png("sand") });
    const b = parse({ "textures/b.png": png("sand"), "textures/a.png": png("dirt"), "mod.json": manifest });
    const c = parse({ "mod.json": manifest, "textures/a.png": png("stone"), "textures/b.png": png("sand") });
    if (!a.ok || !b.ok || !c.ok) throw new Error("devrait réussir");
    expect(a.pkg.hash).toBe(b.pkg.hash);
    expect(a.pkg.hash).not.toBe(c.pkg.hash);
    expect(contentHash("x")).toHaveLength(64);
  });

  test("refuse : pas un PNG, mauvaise taille, base64 invalide, trop lourd", () => {
    expect(() => validatePng(Buffer.from("pas un png du tout, juste du texte...").toString("base64"), "x")).toThrow(/pas un fichier PNG/);
    expect(() => validatePng(withSize(png("stone"), 32, 32), "x")).toThrow(/32×32/);
    expect(() => validatePng(withSize(png("stone"), 16, 8), "x")).toThrow(/16×8/);
    expect(() => validatePng("***", "x")).toThrow(/base64/);
    const big = Buffer.concat([Buffer.from(png("stone"), "base64"), Buffer.alloc(MAX_TEXTURE_BYTES)]).toString("base64");
    expect(() => validatePng(big, "x")).toThrow(/Kio/);
    expect(failure({ "mod.json": manifest, "textures/x.png": withSize(png("stone"), 64, 64) })).toMatch(/64×64/);
  });

  test("refuse un bloc qui référence une texture absente ou un nom de texture invalide", () => {
    expect(failure({ "mod.json": manifest, "blocks.json": blocks({ name: "b", texture: "fantome" }) })).toMatch(/fantome/);
    expect(failure({ "mod.json": manifest, "blocks.json": blocks({ name: "b", texture: "../x" }) })).toMatch(/nom de texture invalide/);
    expect(failure({ "mod.json": manifest, "blocks.json": blocks({ name: "b", top: "#fff000", textures: 3 }) })).toMatch(/textures/);
  });

  test("couleur toujours exigée sans texture ; faces : side retombe sur top, bottom sur side", () => {
    expect(failure({ "mod.json": manifest, "blocks.json": blocks({ name: "b" }) })).toMatch(/couleur|texture/);
    const r = parse({
      "mod.json": manifest,
      "blocks.json": blocks({ name: "b", textures: { top: "a", bottom: "b" } }),
      "textures/a.png": png("dirt"),
      "textures/b.png": png("sand"),
    });
    if (!r.ok) throw new Error(r.error);
    expect(r.pkg.blocks[0]!.textures).toEqual({ top: "a", side: "a", bottom: "b" });
  });

  test("normalizeFiles garde textures/*.png et ignore les autres dossiers", () => {
    const out = normalizeFiles(
      new Map([
        ["mod/mod.json", "{}"],
        ["mod/textures/a.png", "AAAA"],
        ["mod/textures/A.png", "AAAA"],
        ["mod/textures/sous/a.png", "AAAA"],
        ["mod/autre/a.png", "AAAA"],
        ["mod/textures/a.jpg", "AAAA"],
      ]),
    );
    expect([...out.keys()].sort()).toEqual(["mod.json", "textures/a.png"]);
  });
});

describe("mods : textures dans le registre", () => {
  test("le mod exemple déclare ses textures après celles du jeu et ses blocs les utilisent", async () => {
    const w = fakeWorkers(evalModule);
    const manager = new ModManager(new MemoryModStorage(), { createWorker: w.createWorker });
    expect((await manager.install(exampleModFiles())).ok).toBe(true);
    await manager.setEnabled("exemple", true);
    const active = await manager.prepare();
    const registry = createDefaultRegistry();
    const base = registry.textureCount;
    active.registerBlocks(registry);
    expect(registry.textureNames.slice(base)).toEqual(["exemple:or", "exemple:rubis"]);
    const rubis = registry.tilesOf(registry.require("exemple:rubis"));
    expect(rubis.top).toBe(registry.textureNames.indexOf("exemple:rubis"));
    expect(rubis.side).toBe(rubis.top);
    expect(registry.tilesOf(registry.require("exemple:or")).top).toBe(registry.textureNames.indexOf("exemple:or")); // bloc déclaré par script
    expect([...active.textureData().keys()].sort()).toEqual(["exemple:or", "exemple:rubis"]);
    active.dispose();
  });
});
