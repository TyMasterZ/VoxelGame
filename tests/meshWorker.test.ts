import * as THREE from "three";
import { describe, expect, test } from "vitest";
import type { WorkerLike } from "../src/modding/scripted";
import { ChunkRenderer } from "../src/render/chunkRenderer";
import { MeshPool } from "../src/render/meshPool";
import { BlockRegistry, createDefaultRegistry } from "../src/world/blocks";
import { CHUNK_SIZE, chunkKey } from "../src/world/chunk";
import { meshChunk } from "../src/world/mesher";
import { type AreaChunk, createMeshJob, type MeshRequest } from "../src/world/meshJob";
import { createTerrain, type TerrainSpec } from "../src/world/terrain";
import { World } from "../src/world/world";

/** Monde généré comme dans le jeu, avec sa description du relief. */
function gameWorld(kind: "torus" | "bounded" = "torus") {
  const registry = createDefaultRegistry();
  const terrain: TerrainSpec = { seed: 7, profile: { kind, faceChunks: 32 }, ores: [{ block: registry.require("base:obsidian"), minY: -100, maxY: 20, chance: 0.02 }] };
  const { generate, topology } = createTerrain(terrain, registry);
  const world = new World(registry, generate);
  world.topology = topology;
  world.terrain = terrain;
  return world;
}

/** Ce que le rendu envoie au Worker pour (cx, cy, cz) : le chunk, ses 26 voisins et leurs journaux. */
function areaOf(world: World, cx: number, cy: number, cz: number): AreaChunk[] {
  const out: AreaChunk[] = [];
  const seen = new Set<string>();
  for (let dy = -1; dy <= 1; dy++)
    for (let dz = -1; dz <= 1; dz++)
      for (let dx = -1; dx <= 1; dx++) {
        const ref = world.topology!.chunk(cx + dx, cz + dz);
        if (!ref) continue;
        const key = chunkKey(ref.cx, cy + dy, ref.cz);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ cx: ref.cx, cy: cy + dy, cz: ref.cz, edits: world.chunkEdits(key), falls: world.streams.list(ref.cx, cy + dy, ref.cz) });
      }
  return out;
}

const setupOf = (world: World) => ({ terrain: world.terrain!, registry: world.registry.exportOps() });

/** Workers simulés : copie structurée et réponse asynchrone, comme un vrai ; exécutent le vrai travail de maillage. */
function fakeMeshWorkers(opts: { crash?: boolean } = {}) {
  const created: (WorkerLike & { terminated: boolean })[] = [];
  /** Retenue : les réponses attendent `release` (pour les livrer dans le désordre, comme deux Workers de vitesses différentes). */
  const control = { hold: false, held: [] as (() => void)[] };
  const release = (reverse: boolean) => {
    const list = reverse ? control.held.reverse() : control.held;
    control.held = [];
    for (const deliver of list) deliver();
  };
  const create = (): WorkerLike => {
    let job: ReturnType<typeof createMeshJob> | null = null;
    const w = {
      onmessage: null as ((e: { data: unknown }) => void) | null,
      onerror: null as ((e: unknown) => void) | null,
      terminated: false,
      postMessage(m: unknown) {
        const c = structuredClone(m) as { setup: Parameters<typeof createMeshJob>[0] } | { req: MeshRequest };
        queueMicrotask(() => {
          if (w.terminated) return;
          if ("setup" in c) {
            job = createMeshJob(c.setup);
            return;
          }
          if (opts.crash) {
            w.onerror?.({ message: "panne simulée" });
            return;
          }
          const data = structuredClone({ seq: c.req.seq, data: job!(c.req) });
          const deliver = () => !w.terminated && w.onmessage?.({ data });
          if (control.hold) control.held.push(deliver);
          else deliver();
        });
      },
      terminate() {
        w.terminated = true;
      },
    };
    created.push(w);
    return w;
  };
  return { create, created, control, release };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

/** Maillages affichés, par position dans la scène : positions des sommets (solides et fluides séparés). */
function sceneMeshes(scene: THREE.Scene): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const o of scene.children) {
    if (!(o instanceof THREE.Mesh)) continue;
    const e = o.matrix.elements;
    const tag = `${e[12]},${e[13]},${e[14]},${o.renderOrder}`;
    out.set(tag, [...(o.geometry.getAttribute("position").array as Float32Array)]);
  }
  return out;
}

describe("registre rejoué", () => {
  test("mêmes ids, mêmes tuiles, mêmes fluides (blocs de mod compris)", () => {
    const r = createDefaultRegistry();
    r.declareTexture("mod:ruby");
    r.register({ name: "mod:ruby", solid: true, transparent: false, top: 1, side: 2, bottom: 3, textures: { side: "mod:ruby" } });
    r.registerFluid({ name: "mod:acid", color: 0x00ff00, alpha: 0.5, viscosity: 2, hot: false });
    r.register({ name: "mod:after", solid: true, transparent: false, top: 0, side: 0, bottom: 0 });
    const copy = BlockRegistry.fromOps(r.exportOps());
    expect(copy.size).toBe(r.size);
    for (let id = 0; id < r.size; id++) {
      expect(copy.get(id)).toEqual(r.get(id));
      expect(copy.tilesOf(id)).toEqual(r.tilesOf(id));
    }
    expect(copy.textureNames).toEqual(r.textureNames);
    expect(copy.fluidBlock("mod:acid", "source")).toBe(r.fluidBlock("mod:acid", "source"));
    expect(copy.fluidDef("mod:acid")).toEqual(r.fluidDef("mod:acid"));
  });
});

describe("travail de maillage du Worker", () => {
  for (const kind of ["torus", "bounded"] as const) {
    test(`même maillage que le fil principal, journaux compris (${kind})`, () => {
      const world = gameWorld(kind);
      const job = createMeshJob(setupOf(world));
      const stone = world.registry.require("base:stone");
      const water = world.registry.fluidBlock("base:water", 8);
      // Modifications dans le chunk, au bord du voisin, en diagonale et de l'autre côté du bord du tore (x = 0 ↔ x = 511).
      for (const [x, y, z, id] of [[3, 20, 3, stone], [16, 21, 5, 0], [15, 22, 15, water], [0, 18, 2, stone], [-1, 18, 2, stone], [511, 19, 40, 0]] as const) world.setBlock(x, y, z, id);
      let seq = 0;
      for (const [cx, cy, cz] of [[0, 1, 0], [1, 1, 0], [0, 1, 1], [31, 1, 0], [5, 0, 5], [0, -2, 0]] as const) {
        if (kind === "bounded" && cx === 31) continue;
        const chunk = world.getChunk(cx, cy, cz);
        expect(job({ seq: ++seq, cx, cy, cz, area: areaOf(world, cx, cy, cz) }), `${cx},${cy},${cz}`).toEqual(meshChunk(world, chunk));
      }
    });
  }

  test("une case d'eau qui se vide est dessinée de même par le Worker", () => {
    const world = gameWorld();
    world.ghostClock = () => 0;
    const job = createMeshJob(setupOf(world));
    world.setBlock(3, 90, 3, world.registry.fluidBlock("base:water", 14));
    world.setBlock(3, 90, 3, 0);
    const area = areaOf(world, 0, 5, 0).map((a) => ({ ...a, edits: [...a.edits, ...world.drainingCells(chunkKey(a.cx, a.cy, a.cz))] }));
    const data = job({ seq: 1, cx: 0, cy: 5, cz: 0, area });
    expect(data.fluid).toBeDefined();
    expect(data).toEqual(meshChunk(world, world.getChunk(0, 5, 0)));
  });

  test("une chute mince est dessinée de même par le Worker, d'un chunk à l'autre", () => {
    const world = gameWorld();
    const job = createMeshJob(setupOf(world));
    const water = (level: number) => world.registry.fluidBlock("base:water", level);
    // Du bord d'une dalle, à la limite de deux chunks, sur deux couches de chunks : tout en bas, le bord est hors de portée du Worker.
    world.setBlock(15, 99, 3, world.registry.require("base:stone"));
    world.setBlock(15, 100, 3, water(8));
    world.setBlock(16, 100, 3, water(6));
    for (let y = 99; y > 67; y--) world.setBlock(16, y, 3, water(16));
    for (const [cx, cy, cz] of [[1, 6, 0], [1, 5, 0], [1, 4, 0], [0, 6, 0]] as const) {
      const data = job({ seq: 1, cx, cy, cz, area: areaOf(world, cx, cy, cz) });
      expect(data.streams !== undefined, `${cx},${cy},${cz}`).toBe(cx === 1);
      expect(data).toEqual(meshChunk(world, world.getChunk(cx, cy, cz)));
    }
  });

  test("une modification annulée côté jeu disparaît aussi dans le Worker", () => {
    const world = gameWorld();
    const job = createMeshJob(setupOf(world));
    const before = job({ seq: 1, cx: 2, cy: 1, cz: 2, area: areaOf(world, 2, 1, 2) });
    world.setBlock(40, 30, 40, world.registry.require("base:stone"));
    const during = job({ seq: 2, cx: 2, cy: 1, cz: 2, area: areaOf(world, 2, 1, 2) });
    expect(during).not.toEqual(before);
    // Un autre monde, sans cette modification : le Worker doit revenir au chunk généré.
    const fresh = gameWorld();
    expect(job({ seq: 3, cx: 2, cy: 1, cz: 2, area: areaOf(fresh, 2, 1, 2) })).toEqual(before);
  });
});

describe("rendu avec Workers", () => {
  async function settle(renderer: ChunkRenderer, pool: MeshPool | null, x: number, z: number) {
    for (let i = 0; i < 500; i++) {
      renderer.update(x, 40, z);
      await flush();
      const r = renderer as unknown as { ready: unknown[]; cursor: number; pending: unknown[]; remesh: Set<unknown> };
      if ((!pool || pool.pending === 0) && r.ready.length === 0 && r.cursor >= r.pending.length && r.remesh.size === 0) {
        renderer.update(x, 40, z);
        await flush();
        if ((!pool || pool.pending === 0) && r.ready.length === 0) return;
      }
    }
    throw new Error("le rendu ne se stabilise pas");
  }

  async function both(edit?: (w: World) => void, crash = false) {
    const local = gameWorld();
    const remote = gameWorld();
    edit?.(local);
    edit?.(remote);
    const sceneA = new THREE.Scene();
    const a = new ChunkRenderer(sceneA, local, { viewDistance: 2, meshBudget: 10_000 });
    const fake = fakeMeshWorkers({ crash });
    const pool = new MeshPool(fake.create, setupOf(remote), 2);
    const sceneB = new THREE.Scene();
    const b = new ChunkRenderer(sceneB, remote, { viewDistance: 2, meshBudget: 10_000, pool });
    await settle(a, null, 200, 200);
    await settle(b, pool, 200, 200);
    return { local, remote, a, b, sceneA, sceneB, pool, fake };
  }

  test("affiche exactement ce que le maillage sur le fil principal affiche", async () => {
    const t = await both((w) => w.setBlock(205, 30, 198, w.registry.require("base:wood")));
    expect(sceneMeshes(t.sceneB)).toEqual(sceneMeshes(t.sceneA));
    expect(sceneMeshes(t.sceneB).size).toBeGreaterThan(10);
  });

  test("le monde du jeu ne génère pas les chunks affichés (seul le Worker les génère)", async () => {
    const t = await both();
    expect(t.local.hasChunk(13, 2, 12)).toBe(true);
    expect(t.remote.hasChunk(13, 2, 12)).toBe(false);
  });

  test("une modification pendant le maillage : la réponse périmée, même arrivée en dernier, est ignorée", async () => {
    const t = await both();
    const wood = t.remote.registry.require("base:wood");
    t.fake.control.hold = true;
    t.remote.setBlock(201, 33, 201, wood);
    t.b.update(200, 40, 200); // première demande partie, réponse retenue
    await flush();
    t.remote.setBlock(202, 33, 201, wood); // modifié avant la réponse : nouvelle demande
    t.b.update(200, 40, 200);
    await flush();
    t.fake.control.hold = false;
    t.fake.release(true); // la réponse la plus récente arrive d'abord, la périmée ensuite
    await settle(t.b, t.pool, 200, 200);
    t.local.setBlock(201, 33, 201, wood);
    t.local.setBlock(202, 33, 201, wood);
    await settle(t.a, null, 200, 200);
    expect(sceneMeshes(t.sceneB)).toEqual(sceneMeshes(t.sceneA));
  });

  test("Worker en panne : le rendu repasse au fil principal et affiche tout", async () => {
    const t = await both(undefined, true);
    expect(t.pool.failed).toBe(true);
    expect(t.fake.created.every((w) => w.terminated)).toBe(true);
    expect(sceneMeshes(t.sceneB)).toEqual(sceneMeshes(t.sceneA));
  });
});

describe("journal reçu pour un chunk non chargé", () => {
  test("il est marqué à remailler (le Worker le maille sans que le jeu l'ait chargé)", () => {
    const world = gameWorld();
    world.takeDirty();
    world.restoreChunkEdits(5, 1, 5, [[0, world.registry.require("base:stone")]]);
    expect(world.hasChunk(5, 1, 5)).toBe(false);
    const dirty = world.takeDirty();
    expect(dirty).toContain("5,1,5");
    expect(dirty).toContain("4,1,5"); // la cellule 0 touche le voisin −x
    // Bord du tore : le voisin −x du chunk 0 est le chunk 31.
    world.restoreChunkEdits(0, 1, 5, [[0, world.registry.require("base:stone")]]);
    expect(world.takeDirty()).toContain("31,1,5");
  });
});
