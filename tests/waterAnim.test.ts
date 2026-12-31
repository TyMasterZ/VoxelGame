/** Réglages visuels : bout d'un jet en pente, chute à vitesse constante, flaque au contour continu. */
import * as THREE from "three";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ChunkRenderer } from "../src/render/chunkRenderer";
import type { MeshPool } from "../src/render/meshPool";
import { DROP, SPILL } from "../src/render/puddleSheet";
import { AIR, createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidEngine } from "../src/world/fluidEngine";
import { JET_DROP, meshChunk, type MeshData, WATER_TOP } from "../src/world/mesher";
import { Torus } from "../src/world/torus";
import { World } from "../src/world/world";

function makeWorld() {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== 0) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, 0, z, stone);
  });
  const water = (level: number) => registry.fluidBlock("base:water", level);
  return { registry, stone, world, water };
}

describe("bout d'un jet", () => {
  test.each([[1, 0], [-1, 0], [0, 1], [0, -1]] as const)("sens (%i, %i) : la langue finit où commence la pente de la colonne", (dx, dz) => {
    const { world, water, stone } = makeWorld();
    const at = (i: number): [number, number] => [8 + dx * i, 8 + dz * i];
    const set = (i: number, y: number, id: number) => world.setBlock(at(i)[0], y, at(i)[1], id);
    set(-3, 7, stone);
    set(-3, 8, water(16));
    set(-2, 8, water(14));
    set(-1, 8, water(8));
    for (let y = 7; y >= 1; y--) set(0, y, water(16));
    const fluid = meshChunk(world, world.getChunk(0, 0, 0)).fluid!;
    /** Sommets des faces de dessus dont le centre est dans la case `i` à l'étage `y`. */
    const top = (i: number, y: number) => {
      const out: number[][] = [];
      for (let q = 0; q < fluid.tops.length; q += 4) {
        const v = [0, 1, 2, 3].map((k) => Array.from(fluid.positions.slice((q + k) * 3, (q + k) * 3 + 3)));
        const mid = [0, 2].map((axis) => Math.floor(v.reduce((s, p) => s + p[axis]!, 0) / 4));
        if (fluid.normals[q * 3 + 1] === 1 && mid[0] === at(i)[0] && mid[1] === at(i)[1] && Math.ceil(Math.max(...v.map((p) => p[1]!))) - 1 === y) out.push(...v);
      }
      return out;
    };
    /** Position le long du jet, depuis le milieu de la case de la colonne. */
    const along = (p: number[]) => (p[0]! - at(0)[0] - 0.5) * dx + (p[2]! - at(0)[1] - 0.5) * dz;
    const head = top(0, 7);
    expect(head).not.toHaveLength(0);
    // Les angles libres sont arrondis : la pente va du bord d'arrivée au bord opposé.
    for (const p of head) if (Math.abs(along(p)) > 0.19) expect(p[1]).toBeCloseTo(along(p) < 0 ? 8 : 8 - JET_DROP, 5);
    // La langue arrive au même bord, à la même hauteur.
    const end = top(-1, 8).filter((p) => along(p) === -0.5);
    expect(end).toHaveLength(2);
    for (const p of end) expect(p[1]).toBeCloseTo(8, 5);
    // Les faces de côté suivent la pente : aucun sommet au-dessus d'elle.
    for (let i = 0; i < fluid.positions.length; i += 3) {
      const p = [fluid.positions[i]!, fluid.positions[i + 1]!, fluid.positions[i + 2]!];
      if (Math.abs(along(p) - 0.5) < 1e-6 && p[1]! > 7) expect(p[1]).toBeCloseTo(8 - JET_DROP, 5);
    }
  });

  test("une chute alimentée par une eau posée garde son dessus", () => {
    const { world, water, stone } = makeWorld();
    for (let x = 5; x <= 7; x++) world.setBlock(x, 7, 8, stone);
    for (let x = 5; x <= 7; x++) world.setBlock(x, 8, 8, water(8));
    for (let y = 7; y >= 1; y--) world.setBlock(8, y, 8, water(16));
    const fluid = meshChunk(world, world.getChunk(0, 0, 0)).fluid!;
    const far: number[] = [];
    for (let i = 0; i < fluid.tops.length; i++) if (fluid.normals[i * 3 + 1] === 1 && fluid.positions[i * 3] === 9 && fluid.positions[i * 3 + 1]! > 7) far.push(fluid.positions[i * 3 + 1]!);
    expect(new Set(far)).toEqual(new Set([7 + WATER_TOP]));
  });
});

/** Rendu avec une horloge commandée. */
function screen(topology?: Torus, delay = 0) {
  const t = makeWorld();
  if (topology) t.world.topology = topology;
  let ms = 10_000;
  vi.spyOn(performance, "now").mockImplementation(() => ms);
  t.world.ghostClock = () => ms;
  const scene = new THREE.Scene();
  /** Workers simulés : chaque maillage arrive `delay` images après sa demande. */
  const waiting: { left: number; deliver: () => void }[] = [];
  const pool = {
    free: true,
    request: (req: { cx: number; cy: number; cz: number }, done: (data: MeshData) => void) => {
      const data = meshChunk(t.world, t.world.getChunk(req.cx, req.cy, req.cz));
      waiting.push({ left: delay, deliver: () => done(data) });
      return waiting.length + 1;
    },
    dispose: () => {},
  } as unknown as MeshPool;
  const renderer = new ChunkRenderer(scene, t.world, { viewDistance: 2, meshBudget: 10_000, ...(delay > 0 ? { pool } : {}) });
  const frame = () => {
    for (const w of [...waiting]) {
      if (--w.left > 0) continue;
      waiting.splice(waiting.indexOf(w), 1);
      w.deliver();
    }
    renderer.update(8, 8, 8);
  };
  for (let i = 0; i < 3 + 4 * delay; i++) frame();
  // Le moteur voit les poses dès le départ.
  const engine = new FluidEngine(t.world, { cuveSpeed: 1 });
  const meshes = () => scene.children.filter((o): o is THREE.Mesh => o instanceof THREE.Mesh);
  const attr = (o: THREE.Mesh, name: string) => (o.geometry as THREE.BufferGeometry).getAttribute(name)?.array as Float32Array | undefined;
  /** Hauteurs affichées à l'instant des sommets des faces d'eau dessinées (maillages des chunks). */
  const heights = (): number[] =>
    meshes().flatMap((o) => {
      const [prev, birth, sheet, moving, at] = ["aPrev", "aBirth", "aSheet", "aTop", "position"].map((n) => attr(o, n));
      if (!prev) return [];
      const index = (o.geometry as THREE.BufferGeometry).index!.array;
      const out: number[] = [];
      for (let q = 0; q < index.length; q += 6) {
        if (index[q] === index[q + 1]) continue; // face masquée
        for (let i = (q / 6) * 4; i < (q / 6) * 4 + 4; i++) {
          const k = Math.min(1, Math.max(0, (ms / 1000 - birth![i]!) / (sheet![i]! || 0.12)));
          const y = at![i * 3 + 1]!;
          out.push((moving![i]! > 0 ? prev[i]! + (y - prev[i]!) * k : y) + o.matrix.elements[13]!);
        }
      }
      return out;
    });
  /** Triangles du maillage des flaques : sommets en coordonnées du monde. */
  const flaque = (): [number, number, number][][] =>
    meshes().flatMap((o) => {
      if (attr(o, "aPrev") || !attr(o, "aTrait") || !o.visible) return [];
      const g = o.geometry as THREE.BufferGeometry;
      const at = attr(o, "position")!;
      const index = g.index!.array;
      const vertex = (i: number): [number, number, number] => [at[i * 3]! + o.position.x, at[i * 3 + 1]! + o.position.y, at[i * 3 + 2]! + o.position.z];
      return Array.from({ length: g.drawRange.count / 3 }, (_, f) => [0, 1, 2].map((v) => vertex(index[f * 3 + v]!)));
    });
  /** Cases d'eau des maillages de chunk (« x,y,z », repère du joueur) : vrai si au moins une de leurs faces est dessinée. */
  const faces = (): Map<string, boolean> => {
    const out = new Map<string, boolean>();
    for (const o of meshes()) {
      if (!attr(o, "aPrev")) continue;
      const at = attr(o, "position")!;
      const normal = attr(o, "normal")!;
      const index = (o.geometry as THREE.BufferGeometry).index!.array;
      for (let q = 0; q < index.length / 6; q++) {
        const along = (axis: number) => [0, 1, 2, 3].map((v) => at[(q * 4 + v) * 3 + axis]!);
        // Le milieu de la face, un peu vers l'intérieur de l'eau.
        const middle = (axis: number) => Math.floor(along(axis).reduce((sum, v) => sum + v, 0) / 4 - 0.01 * normal[q * 12 + axis]!);
        const x = middle(0) + o.matrix.elements[12]!;
        const z = middle(2) + o.matrix.elements[14]!;
        const y = (normal[q * 12 + 1]! > 0 ? Math.ceil(Math.max(...along(1))) - 1 : Math.floor(Math.min(...along(1)))) + o.matrix.elements[13]!;
        const key = `${x},${y},${z}`;
        out.set(key, (out.get(key) ?? false) || index[q * 6] !== index[q * 6 + 1]);
      }
    }
    return out;
  };
  return { ...t, engine, renderer, faces, frame, heights, flaque, wait: (value: number) => (ms += value), now: () => ms };
}

afterEach(() => vi.restoreAllMocks());

describe("chute d'un bloc posé", () => {
  /** Instants d'application irréguliers autour du battement de 250 ms. */
  const JITTER = [0, 60, -60, 40, -50, 55, -55, 0, 30, -60, 60, -30, 10, -10, 50, -40, 20, 0];

  test.each([1, 2])("%i bloc(s) : vitesse constante, sans espace, étirement borné, à travers une limite de chunk", (blocks) => {
    const t = screen();
    const start = 19;
    for (let i = 0; i < blocks; i++) t.world.setBlock(8, start + i, 8, t.water(16));
    for (let i = 0; i < 3; i++) t.frame();
    // La pose est terminée avant la première chute.
    t.wait(1000);
    const origin = t.now();
    let low = start;
    let done = 0;
    const seen: { time: number; bottom: number; top: number; moved: number; falling: boolean; foot: number; summit: number }[] = [];
    while (done < 18 || t.now() < origin + 250 * 20) {
      if (done < 18 && t.now() >= origin + 250 * (done + 1) + JITTER[done]!) {
        t.world.setBlock(8, low + blocks - 1, 8, AIR);
        t.world.setBlock(8, --low, 8, t.water(16));
        done++;
      }
      t.frame();
      // Un remaillage pour une autre raison ne change rien.
      if (done === 5) t.world.setBlock(10, low, 8, seen.length % 2 ? t.stone : AIR);
      t.frame();
      // Tant qu'il tombe, le bloc est dessiné à part ; arrivé, il est rendu à son bloc.
      const drop = t.flaque().flat();
      expect(drop.length > 0).not.toBe(t.heights().length > 0);
      const y = drop.length > 0 ? drop.map((p) => p[1]) : t.heights();
      /** Largeur au sol et tout en haut. */
      const width = (from: number) => {
        const x = drop.filter((p) => Math.abs(p[1] - from) < 1e-6).map((p) => p[0]);
        return Math.max(...x) - Math.min(...x);
      };
      seen.push({ time: t.now() - origin, bottom: Math.min(...y), top: Math.max(...y), moved: done, falling: drop.length > 0, foot: width(Math.min(...y)), summit: width(Math.max(...y)) });
      t.wait(1000 / 60);
    }
    const falling = seen.filter((s) => s.falling && s.moved >= 2 && s.moved < 18);
    expect(falling.length).toBeGreaterThan(200);
    for (let i = 1; i < falling.length; i++) {
      const step = falling[i - 1]!.bottom - falling[i]!.bottom;
      expect(step).toBeGreaterThan(0.045);
      expect(step).toBeLessThan(0.09);
    }
    /** Ce dont le sommet dépasse le dessus plat. */
    const extra = (s: (typeof seen)[number]) => s.top - s.bottom - (blocks - 1) - WATER_TOP;
    let worst = 0;
    for (let i = 0; i < seen.length; i++) {
      expect(extra(seen[i]!)).toBeGreaterThan(-0.01);
      expect(extra(seen[i]!)).toBeLessThan(DROP.rise + 0.01);
      if (i > 0) worst = Math.max(worst, Math.abs(extra(seen[i]!) - extra(seen[i - 1]!)));
    }
    // Déformation progressive, sans saut, jusqu'au plafond ; le bas garde la largeur du bloc.
    expect(worst).toBeLessThan(0.08);
    expect(Math.max(...falling.map(extra))).toBeGreaterThan(DROP.rise - 0.02);
    for (const s of falling) expect(s.foot).toBeCloseTo(1, 5);
    for (const s of falling.filter((f) => extra(f) > DROP.rise - 0.02)) expect(s.summit).toBeLessThan(0.3);
    const last = seen.at(-1)!;
    expect(last.falling).toBe(false);
    expect(last.bottom).toBeCloseTo(low, 2);
    expect(last.top - last.bottom).toBeCloseTo(blocks - 1 + WATER_TOP, 2);
  });
});

describe("flaque", () => {
  test("rond puis carré, sans saut, ouverture depuis le centre, puis plus rien", () => {
    const t = screen();
    const { engine } = t;
    t.world.setBlock(8, 1, 8, t.water(16));
    const frames: { time: number; volume: number; far: number; near: number; axis: number; diagonal: number; blocks: number; count: number }[] = [];
    const origin = t.now();
    let steps = 0;
    while (t.now() < origin + 4000) {
      if (t.now() >= origin + 50 * (steps + 1)) {
        engine.step();
        steps++;
      }
      t.frame();
      const triangles = t.flaque();
      let volume = 0;
      let far = 0;
      let near = Infinity;
      let axis = 0;
      let diagonal = 0;
      for (const [a, b, c] of triangles) {
        // Aire projetée au sol : nulle pour une paroi.
        const area = Math.abs((b![0] - a![0]) * (c![2] - a![2]) - (c![0] - a![0]) * (b![2] - a![2])) / 2;
        volume += (area * (a![1] + b![1] + c![1] - 3)) / 3;
        if (area < 1e-6) continue;
        for (const [x, , z] of [a!, b!, c!]) {
          const [dx, dz] = [x - 8.5, z - 8.5];
          const d = Math.hypot(dx, dz);
          far = Math.max(far, d);
          near = Math.min(near, d);
          axis = Math.max(axis, Math.abs(dx));
          diagonal = Math.max(diagonal, Math.abs(dx + dz) / Math.SQRT2);
        }
      }
      frames.push({ time: t.now() - origin, volume, far, near, axis, diagonal, blocks: t.heights().length, count: triangles.length });
      t.wait(1000 / 60);
    }
    const shown = frames.filter((f) => f.count > 0);
    expect(shown.length).toBeGreaterThan(90);
    const first = frames.indexOf(shown[0]!);
    // Pas de trou dans l'affichage, ni de bloc en double.
    expect(frames.slice(first, first + shown.length).every((f) => f.count > 0 && f.blocks === 0)).toBe(true);
    for (const f of shown) expect(f.volume).toBeLessThanOrEqual(1.02);
    for (let i = 1; i < shown.length; i++) {
      expect(Math.abs(shown[i]!.far - shown[i - 1]!.far)).toBeLessThan(0.12);
      expect(Math.abs(shown[i]!.volume - shown[i - 1]!.volume)).toBeLessThan(0.12);
      if (shown[i - 1]!.near < Infinity) expect(shown[i]!.near - shown[i - 1]!.near).toBeLessThan(0.2);
    }
    /** Images entre deux instants (ms) après le début de l'étalement. */
    const between = (from: number, to: number) => shown.filter((f) => f.time - shown[0]!.time >= from && f.time - shown[0]!.time <= to);
    // Rond d'abord : la diagonale ne dépasse guère les côtés.
    for (const f of between(230, 300)) expect(f.diagonal).toBeLessThan(f.axis * 1.12);
    // Puis le carré plein des trois cases, coins vifs, tenu et gardé à l'ouverture.
    for (const f of between(650, 1600)) {
      expect(f.axis).toBeCloseTo(1.5, 5);
      expect(f.diagonal).toBeCloseTo(1.5 * Math.SQRT2, 5);
    }
    expect(shown.some((f) => f.near > 0.6)).toBe(true);
    expect(frames.at(-1)!.count).toBe(0);
    expect(frames.at(-1)!.blocks).toBe(0);
    expect(shown.at(-1)!.time - shown[0]!.time).toBeGreaterThan(1500);
    expect(shown.at(-1)!.time - shown[0]!.time).toBeLessThan(2000);
    expect(engine.water.activeCount).toBe(0);
  });
});

describe("flaques voisines", () => {
  test.each([0, 4])("deux blocs posés à %i battement(s) d'écart : une seule couche, aucun bloc dessiné en plus, puis plus rien", (beats) => {
    const t = screen();
    const { engine } = t;
    const origin = t.now();
    let steps = 0;
    let second = false;
    let shown = 0;
    t.world.setBlock(8, 1, 8, t.water(16));
    while (t.now() < origin + 5000) {
      if (!second && t.now() >= origin + 250 * beats) {
        t.world.setBlock(9, 1, 8, t.water(16));
        second = true;
      }
      if (t.now() >= origin + 50 * (steps + 1)) {
        engine.step();
        steps++;
      }
      t.frame();
      const triangles = t.flaque();
      if (triangles.length > 0) {
        shown++;
        // Un même point du sol n'est couvert qu'une fois : au centre d'un carré de la grille, au plus une surface.
        let layers = 0;
        for (const [a, b, c] of triangles) {
          const side = (p: number[], q: number[]) => (q[0]! - p[0]!) * (8.93 - p[2]!) - (q[2]! - p[2]!) * (9.06 - p[0]!);
          const s = [side(a!, b!), side(b!, c!), side(c!, a!)];
          if (s.every((v) => v > 0) || s.every((v) => v < 0)) layers++;
        }
        expect(layers).toBeLessThanOrEqual(1);
      }
      t.wait(1000 / 60);
    }
    expect(shown).toBeGreaterThan(90);
    expect(t.flaque()).toHaveLength(0);
    expect(t.heights()).toHaveLength(0);
  });
});

type Screen = ReturnType<typeof screen>;

/** Joue `ms` millisecondes à 60 images par seconde, le moteur à 20 pas par seconde ; `each` reçoit le temps écoulé après chaque image. */
function play(t: Screen, ms: number, each: (time: number) => void, before: (time: number) => void = () => {}) {
  const origin = t.now();
  let steps = 0;
  while (t.now() < origin + ms) {
    const time = t.now() - origin;
    before(time);
    if (time >= 50 * (steps + 1)) {
      t.engine.step();
      steps++;
    }
    t.frame();
    each(time);
    t.wait(1000 / 60);
  }
}

/** Cases de la couche y = 1 autour de (8, 8) qui ont de l'eau : niveau (-1 pour une source), et si leurs faces sont masquées. */
function water(t: Screen) {
  const faces = t.faces();
  const out: { x: number; z: number; level: number; masked: boolean }[] = [];
  for (let z = 5; z <= 11; z++)
    for (let x = 5; x <= 15; x++) {
      const f = t.registry.get(t.world.getBlock(x, 1, z)).fluid;
      if (f && (f.source || f.level > 0)) out.push({ x, z, level: f.source ? -1 : f.level, masked: faces.get(`${x},1,${z}`) === false });
    }
  return out;
}

/** Vrai si le maillage animé a un sommet strictement dans la case. */
const covers = (t: Screen, x: number, z: number) => t.flaque().some((tri) => tri.some((p) => p[0] > x + 0.01 && p[0] < x + 0.99 && p[2] > z + 0.01 && p[2] < z + 0.99));

describe("une case n'est masquée que si elle est dessinée", () => {
  test.each([4, 5, 6])("source posée à %i cases : sa nappe est visible dès son arrivée", (distance) => {
    for (let delay = 200; delay <= 1700; delay += 150) {
      const t = screen();
      t.world.setBlock(8, 1, 8, t.water(16));
      let placed = false;
      let foreign = 0;
      let masked = 0;
      play(
        t,
        3500,
        () => {
          const drawn = t.flaque().length > 0;
          for (const c of water(t)) {
            if (c.masked) expect(drawn, `case ${c.x},${c.z} à ${delay}`).toBe(true);
            // Source, ou niveau qu'aucune flaque ne donne : ce n'est pas la flaque.
            if (c.level < 0 || c.level > FLUID_LEVELS / 2) expect(c.masked, `eau étrangère en ${c.x},${c.z} à ${delay}`).toBe(false);
            if (c.level < 0 || c.level > FLUID_LEVELS / 2) foreign++;
            if (c.masked) masked++;
          }
        },
        (time) => {
          if (placed || time < delay) return;
          placed = true;
          t.world.setBlock(8 + distance, 1, 8, t.registry.require("base:water_source"));
        },
      );
      // La flaque a bien eu lieu, et la nappe aussi.
      expect(masked).toBeGreaterThan(0);
      expect(foreign).toBeGreaterThan(0);
      vi.restoreAllMocks();
    }
  });

  test("solide posé puis retiré sur un côté : la case revient à ses blocs", () => {
    const t = screen();
    t.world.setBlock(8, 1, 8, t.water(16));
    let stage = 0;
    let checked = 0;
    play(
      t,
      1100,
      (time) => {
        if (time < 750) return;
        for (const c of water(t)) if (c.masked) expect(covers(t, c.x, c.z), `case ${c.x},${c.z} à ${time}`).toBe(true);
        checked++;
      },
      (time) => {
        if (stage === 0 && time >= 500) t.world.setBlock(9, 1, 8, (stage++, t.stone));
        else if (stage === 1 && time >= 700) t.world.setBlock(9, 1, 8, (stage++, AIR));
      },
    );
    expect(checked).toBeGreaterThan(10);
  });

  test("à la couture du tore, les neuf cases sont masquées et dessinées d'un seul tenant", () => {
    const torus = new Torus(4);
    const t = screen(torus);
    t.world.setBlock(0, 1, 8, t.water(16));
    let seen = 0;
    play(t, 1600, (time) => {
      if (time < 900 || time > 1200) return;
      const faces = t.faces();
      for (const x of [-1, 0, 1]) for (const z of [7, 8, 9]) expect(faces.get(`${x},1,${z}`), `case ${x},${z}`).toBe(false);
      const xs = t.flaque().flat().map((p) => p[0]);
      expect([Math.min(...xs), Math.max(...xs)]).toEqual([-1, 2]);
      seen++;
    });
    expect(seen).toBeGreaterThan(10);
  });

  test("bloc de lave : la flaque de l'eau, quatre fois plus lente ; côte à côte, chacune garde son rythme", () => {
    /** Instants où chaque flaque est dessinée, de la première à la dernière image. */
    const seen = (...names: string[]) => {
      const t = screen();
      names.forEach((name, i) => t.world.setBlock(4 + 6 * i, 1, 8, t.registry.fluidBlock(name, FLUID_LEVELS)));
      const spans = names.map(() => [Infinity, -Infinity]);
      play(t, 10_000, (time) => {
        const xs = t.flaque().flat().map((p) => p[0]);
        names.forEach((_, i) => {
          if (!xs.some((x) => Math.abs(x - 4.5 - 6 * i) < 2.5)) return;
          spans[i] = [Math.min(spans[i]![0]!, time), Math.max(spans[i]![1]!, time)];
        });
      });
      for (const y of [1, 2]) for (let x = 0; x < CHUNK_SIZE; x++) expect(t.world.getBlock(x, y, 8)).toBe(AIR);
      vi.restoreAllMocks();
      return spans.map(([from, to]) => to! - from!);
    };
    const [water] = seen("base:water");
    const [lava] = seen("base:lava");
    expect(lava! / water!).toBeGreaterThan(3.5);
    expect(lava! / water!).toBeLessThan(4.5);
    const [a, b] = seen("base:water", "base:lava");
    expect(Math.abs(a! - water!)).toBeLessThan(120);
    expect(Math.abs(b! - lava!)).toBeLessThan(400);
  });

  test("maillages en retard : ni trou entre le bloc qui tombe, la flaque et les blocs", () => {
    const t = screen(undefined, 4);
    t.world.setBlock(8, 4, 8, t.water(16));
    for (let i = 0; i < 12; i++) t.frame();
    let shown = 0;
    let gaps = 0;
    play(t, 4000, () => {
      // La case quittée reste affichée tant que son chunk n'est pas refait : il ne doit jamais n'y avoir rien à l'écran.
      const wet = [1, 2, 3, 4].some((y) => [-1, 0, 1].some((d) => (t.registry.get(t.world.getBlock(8 + d, y, 8)).fluid?.level ?? 0) > 0));
      const visible = t.flaque().length > 0 || [...t.faces().values()].some(Boolean);
      if (t.flaque().length > 0) shown++;
      if (wet && !visible) gaps++;
    });
    expect(shown).toBeGreaterThan(90);
    expect(gaps).toBe(0);
  });

  test("source qui arrive avec des maillages en retard : la flaque reste jusqu'aux blocs", () => {
    const t = screen(undefined, 4);
    t.world.setBlock(8, 1, 8, t.water(16));
    for (let i = 0; i < 12; i++) t.frame();
    let gaps = 0;
    play(
      t,
      3000,
      () => {
        if (t.flaque().length === 0 && ![...t.faces().values()].some(Boolean)) gaps++;
      },
      (time) => {
        if (time >= 600 && t.world.getBlock(12, 1, 8) === AIR) t.world.setBlock(12, 1, 8, t.registry.require("base:water_source"));
      },
    );
    expect(gaps).toBe(0);
  });
});

describe("chute reçue par à-coups", () => {
  /** Fait descendre d'un bloc la colonne de `n` blocs dont le bas est en `low`. */
  const down = (t: Screen, low: number, n: number) => {
    t.world.setBlock(8, low + n - 1, 8, AIR);
    t.world.setBlock(8, low - 1, 8, t.water(16));
    return low - 1;
  };

  test("deux battements dans un même lot : la colonne ne saute pas d'une case", () => {
    const t = screen();
    let low = 12;
    t.world.setBlock(8, low, 8, t.water(16));
    for (let i = 0; i < 3; i++) t.frame();
    const bottoms: number[] = [];
    for (let beat = 0; beat < 6; beat++) {
      low = down(t, low, 1);
      if (beat === 3) low = down(t, low, 1);
      for (let i = 0; i < 15; i++) {
        t.wait(1000 / 60);
        t.frame();
        const drop = t.flaque().flat();
        if (drop.length > 0) bottoms.push(Math.min(...drop.map((p) => p[1])));
      }
    }
    for (let i = 1; i < bottoms.length; i++) expect(bottoms[i - 1]! - bottoms[i]!).toBeLessThan(0.2);
  });

  test.each([4, 22])("colonne de %i blocs à cheval sur plusieurs chunks : tout est dessiné à part, d'un seul tenant", (n) => {
    const t = screen();
    let low = 13;
    for (let i = 0; i < n; i++) t.world.setBlock(8, low + i, 8, t.water(16));
    for (let i = 0; i < 3; i++) t.frame();
    t.wait(1000);
    for (let beat = 0; beat < 4; beat++) {
      low = down(t, low, n);
      for (let i = 0; i < 15; i++) {
        t.frame();
        // Même un chunk entièrement au milieu de la colonne, où aucun bloc ne change, est refait sans elle.
        // À la première image, ce chunk n'est pas encore refait : ses blocs sont à la même place.
        if (beat > 0 || i > 0) expect([...t.faces().values()].some(Boolean)).toBe(false);
        const y = t.flaque().flat().map((p) => p[1]);
        expect(Math.max(...y) - Math.min(...y)).toBeGreaterThan(n - 1 + WATER_TOP - 0.01);
        t.wait(1000 / 60);
      }
    }
  });
});

/** Cuve 3 × 3 (x et z de 7 à 9) sur un fond de canal en y = 1, parois de `depth` blocs ; `layers` couches d'eau. */
function cuve(t: Screen, layers: number, depth = 3) {
  const canal = t.registry.require("base:canal");
  for (let z = 6; z <= 10; z++)
    for (let x = 6; x <= 10; x++) {
      const wall = x === 6 || x === 10 || z === 6 || z === 10;
      t.world.setBlock(x, 1, z, canal);
      if (wall) for (let y = 2; y < 2 + depth; y++) t.world.setBlock(x, y, z, canal);
    }
  play(t, 1000, () => {});
  for (let y = 0; y < layers; y++) {
    for (let z = 7; z <= 9; z++) for (let x = 7; x <= 9; x++) t.world.setBlock(x, 2 + y, z, t.water(16));
    play(t, 1500, () => {});
  }
}

describe("arrivée dans de l'eau", () => {
  /** Hauteurs du maillage animé, et surface la plus haute des faces d'eau dessinées par les blocs. */
  const look = (t: Screen) => {
    const drop = t.flaque().flat().map((p) => p[1]);
    const water = t.heights();
    return { low: Math.min(...drop), high: Math.max(...drop), surface: water.length > 0 ? Math.max(...water) : undefined, drawn: drop.length > 0 };
  };

  /** Lâche `blocks` blocs au-dessus de la case (8, 8) et vérifie l'engloutissement : ni plaque, ni saut, ni disparition brusque. */
  function sinks(t: Screen, from: number, blocks: number) {
    const before = look(t).surface;
    for (let i = 0; i < blocks; i++) t.world.setBlock(8, from + i, 8, t.water(16));
    const seen: ReturnType<typeof look>[] = [];
    play(t, 3000, () => seen.push(look(t)));
    const after = seen.at(-1)!;
    expect(after.drawn).toBe(false);
    const drawn = seen.filter((s) => s.drawn);
    expect(drawn.length).toBeGreaterThan(20);
    // La goutte ne s'arrête pas et ne s'aplatit pas sur la surface : elle y entre à vitesse constante et disparaît presque engloutie.
    const moving = drawn.slice(8);
    for (let i = 1; i < moving.length; i++) {
      expect(moving[i - 1]!.high - moving[i]!.high, `image ${i}`).toBeLessThan(0.14);
      expect(moving[i]!.high - moving[i - 1]!.high, `image ${i}`).toBeLessThan(0.05);
    }
    const last = drawn.at(-1)!;
    expect(last.high - last.low).toBeLessThan(0.2);
    // La surface des blocs monte sans jamais dépasser son niveau final (pas de plaque) et sans saut.
    // Avant son premier battement, le bloc posé est encore celui du chunk : il n'est pas la surface.
    const surfaces = seen.map((s) => s.surface).filter((v): v is number => v !== undefined && v < from);
    const final = after.surface;
    if (final !== undefined) {
      for (const s of surfaces) expect(s).toBeLessThanOrEqual(final + 0.03);
      if (before !== undefined) for (let i = 1; i < surfaces.length; i++) expect(surfaces[i]! - surfaces[i - 1]!).toBeLessThan(0.06);
    }
  }

  test.each([
    ["avec une couche d'eau", 1, 1],
    ["vide", 0, 1],
    ["avec deux blocs empilés", 1, 2],
  ] as const)("cuve %s", (_, layers, blocks) => {
    const t = screen();
    cuve(t, layers);
    sinks(t, 2 + layers + 4, blocks);
  });

  test("sur une source", () => {
    const t = screen();
    t.world.setBlock(8, 1, 8, t.registry.require("base:water_source"));
    play(t, 3000, () => {});
    sinks(t, 6, 1);
  });
});

describe("flaque au bord d'un vide", () => {
  /** Palier de pierre : x ≤ 8, dessus en y = `step` + 1. */
  function ledge(t: Screen, step: number) {
    for (let y = 1; y <= step; y++) for (let z = 4; z <= 12; z++) for (let x = 4; x <= 8; x++) t.world.setBlock(x, y, z, t.stone);
  }

  test.each([1, 2, 6])("palier de %i : un carré 3 × 3 vu du dessus, en partie en bas, l'eau coule du bord sans trou", (step) => {
    const t = screen();
    ledge(t, step);
    const top = step + 1;
    t.world.setBlock(8, top, 8, t.water(16));
    const seen: { time: number; points: [number, number, number][]; blocks: number }[] = [];
    play(t, 5000, (time) => seen.push({ time, points: t.flaque().flat(), blocks: t.heights().length }));
    const drawn = seen.filter((s) => s.points.length > 0);
    expect(drawn.length).toBeGreaterThan(90);
    // Une fois l'étalement commencé, rien n'est dessiné par les blocs : ni case plate flottante, ni doublon.
    const first = seen.indexOf(drawn[0]!);
    for (const s of seen.slice(first + 2, first + drawn.length)) expect(s.blocks, `à ${s.time}`).toBe(0);
    // Au bas, la part tombée couvre les trois cases au pied du palier.
    const below = drawn.flatMap((s) => s.points).filter((p) => p[1] < 1.3 && p[0] > 9.01);
    expect(Math.max(...below.map((p) => p[0]))).toBeCloseTo(10, 5);
    expect(Math.min(...below.map((p) => p[2]))).toBeCloseTo(7, 5);
    expect(Math.max(...below.map((p) => p[2]))).toBeCloseTo(10, 5);
    // Le front descend sans sauter.
    let front = top;
    for (const s of drawn) {
      const beyond = s.points.filter((p) => p[0] > 9.001).map((p) => p[1]);
      if (beyond.length === 0) continue;
      const low = Math.min(...beyond);
      expect(front - low, `à ${s.time}`).toBeLessThan(0.2);
      front = Math.min(front, low);
    }
    expect(front).toBeCloseTo(1, 5);
    expect(seen.at(-1)!.points).toHaveLength(0);
    expect(seen.at(-1)!.blocks).toBe(0);
  });
});

describe("arrivée dans de l'eau, autres cas", () => {
  /** La goutte est dessinée, descend sans saut ni plaque jusqu'à la surface, puis plus rien. */
  function enters(t: Screen, fluid = "base:water", slower = 1) {
    t.world.setBlock(8, 6, 8, t.registry.fluidBlock(fluid, FLUID_LEVELS));
    const seen: [number, number][] = [];
    play(t, 3000 * slower, () => {
      const y = t.flaque().flat().map((p) => p[1]);
      if (y.length > 0) seen.push([Math.min(...y), Math.max(...y)]);
    });
    expect(seen.length).toBeGreaterThan(20 * slower);
    for (let i = 9; i < seen.length; i++) {
      expect(seen[i - 1]![1] - seen[i]![1], `image ${i}`).toBeLessThan(0.14 / slower);
      expect(seen[i]![1] - seen[i - 1]![1], `image ${i}`).toBeLessThan(0.05);
    }
    expect(seen.at(-1)![1] - seen.at(-1)![0]).toBeLessThan(0.2);
    expect(t.flaque()).toHaveLength(0);
  }

  test("cuve presque pleine", () => {
    const t = screen();
    cuve(t, 2);
    enters(t);
  });

  test.each([
    ["nappe d'une source", [[5, 8]]],
    ["lac", [7, 8, 9].flatMap((x) => [7, 8, 9].map((z) => [x, z]))],
  ] as const)("%s", (_, sources) => {
    const t = screen();
    for (const [x, z] of sources) t.world.setBlock(x!, 1, z!, t.registry.require("base:water_source"));
    play(t, 4000, () => {});
    enters(t);
  });

  test("bloc de lave dans un lac de lave : même entrée, quatre fois plus lente", () => {
    const t = screen();
    for (const x of [7, 8, 9]) for (const z of [7, 8, 9]) t.world.setBlock(x, 1, z, t.registry.require("base:lava_source"));
    play(t, 12_000, () => {});
    enters(t, "base:lava", 4);
  });

  test("canal en eau", () => {
    const t = screen();
    for (let x = 4; x <= 12; x++) for (const z of [7, 9]) t.world.setBlock(x, 1, z, t.stone);
    t.world.setBlock(4, 1, 8, t.registry.require("base:water_source"));
    play(t, 4000, () => {});
    enters(t);
  });
});

describe("parts qui tombent : bords, chunks, cuve et client", () => {
  /**
   * Cases d'eau masquées dans les chunks sans rien de dessiné à leur place. La flaque sur son appui, en couche `high`, n'est pas comptée : son
   * arrondi l'atteint un peu après les blocs.
   */
  function orphans(t: Screen, high: number): string[] {
    const triangles = t.flaque();
    return [...t.faces()].flatMap(([key, drawn]) => {
      const [x, y, z] = key.split(",").map(Number) as [number, number, number];
      if (drawn || y > high || !t.registry.get(t.world.getBlock(x, y, z)).fluid || (y === high && t.world.getBlock(x, y - 1, z) !== AIR)) return [];
      /** Un triangle recouvre la case sur chaque axe. */
      const covered = triangles.some((tri) =>
        [x, y, z].every((low, a) => {
          const v = tri.map((p) => p[a]!);
          return Math.max(...v) > low + 0.001 && Math.min(...v) < low + 0.999;
        }),
      );
      return covered ? [] : [key];
    });
  }

  /** Joue la scène et rend le point dessiné le plus bas. */
  function watch(t: Screen, high: number, ms = 6000): number {
    let low = Infinity;
    play(t, ms, (time) => {
      expect(orphans(t, high), `à ${time}`).toEqual([]);
      for (const p of t.flaque().flat()) low = Math.min(low, p[1]);
    });
    expect(t.flaque()).toHaveLength(0);
    expect(t.heights()).toHaveLength(0);
    return low;
  }

  test.each([
    ["angle du palier", (x: number, z: number) => x <= 8 && z <= 8],
    ["pilier", (x: number, z: number) => x === 8 && z === 8],
  ])("%s : tout descend, rien de masqué sans être dessiné", (_, solid) => {
    const t = screen();
    for (let y = 1; y <= 3; y++) for (let z = 6; z <= 10; z++) for (let x = 6; x <= 10; x++) if (solid(x, z)) t.world.setBlock(x, y, z, t.stone);
    t.world.setBlock(8, 4, 8, t.water(16));
    expect(watch(t, 4)).toBeCloseTo(1, 5);
  });

  test("à travers une limite de chunk verticale", () => {
    const t = screen();
    for (let y = 1; y <= 17; y++) for (let z = 6; z <= 10; z++) for (let x = 6; x <= 8; x++) if (y === 17 || y < 14) t.world.setBlock(x, y, z, t.stone);
    t.world.setBlock(8, 18, 8, t.water(16));
    expect(watch(t, 18, 9000)).toBeCloseTo(1, 5);
  });

  test("bloc posé sur la paroi d'une cuve : dehors il coule jusqu'au sol, dedans il remplit la cuve", () => {
    const t = screen();
    cuve(t, 1);
    t.world.setBlock(6, 5, 8, t.water(16));
    let outside = Infinity;
    play(t, 6000, () => {
      for (const p of t.flaque().flat()) if (p[0] < 5.99) outside = Math.min(outside, p[1]);
    });
    expect(outside).toBeCloseTo(1, 5);
    expect(t.flaque()).toHaveLength(0);
  });

  test("chez le client, les seuls blocs reçus donnent le même écoulement", () => {
    const host = screen();
    for (let z = 6; z <= 10; z++) for (let x = 6; x <= 8; x++) host.world.setBlock(x, 1, z, host.stone);
    const log: [number, number, number, number, number][] = [];
    const origin = host.now();
    host.world.addChangeListener((x, y, z, _, next) => log.push([host.now() - origin, x, y, z, next]));
    host.world.setBlock(8, 2, 8, host.water(16));
    play(host, 5000, () => {});
    vi.restoreAllMocks();

    const client = screen();
    for (let z = 6; z <= 10; z++) for (let x = 6; x <= 8; x++) client.world.setBlock(x, 1, z, client.stone);
    for (let i = 0; i < 60; i++) client.frame();
    client.wait(2000);
    const start = client.now();
    let low = Infinity;
    let drawn = 0;
    let next = 0;
    while (client.now() < start + 6000) {
      while (next < log.length && client.now() - start >= log[next]![0]) client.world.setBlock(log[next]![1], log[next]![2], log[next]![3], log[next++]![4]);
      client.frame();
      expect(orphans(client, 2)).toEqual([]);
      const points = client.flaque().flat();
      if (points.length > 0) drawn++;
      for (const p of points) if (p[0] > 9.01) low = Math.min(low, p[1]);
      client.wait(1000 / 60);
    }
    expect(drawn).toBeGreaterThan(90);
    expect(low).toBeCloseTo(1, 5);
    expect(client.flaque()).toHaveLength(0);
  });
});

describe("rideau et eau étrangère", () => {
  /** Corniche de pierre sous x <= 8, à la hauteur `top` ; le sol est à y = 0. */
  const cliff = (top: number) => {
    const t = screen();
    for (let x = 3; x <= 8; x++) for (let z = 3; z <= 13; z++) t.world.setBlock(x, top, z, t.stone);
    for (let i = 0; i < 40; i++) {
      t.frame();
      t.engine.step();
      t.wait(16);
    }
    return t;
  };

  test("une eau de passage sous le bord, puis retirée : le rideau suit les parts jusqu'au sol", () => {
    const t = cliff(11);
    let placed = false;
    let removed = false;
    let below = 0;
    play(
      t,
      4500,
      (time) => {
        if (!removed) return;
        const faces = t.faces();
        for (let y = 1; y <= 5; y++) {
          const f = t.registry.get(t.world.getBlock(9, y, 8)).fluid;
          if (!f || faces.get(`9,${y},8`) !== false) continue;
          below++;
          const drawn = t.flaque().some((tri) => Math.min(...tri.map((p) => p[1])) < y + 0.99 && Math.max(...tri.map((p) => p[1])) > y && tri.every((p) => p[0] > 8.99 && p[0] < 10.01) && Math.min(...tri.map((p) => p[2])) < 8.9 && Math.max(...tri.map((p) => p[2])) > 8.1);
          expect(drawn, `case 9,${y},8 à ${time}`).toBe(true);
        }
      },
      (time) => {
        if (!placed) {
          placed = true;
          t.world.setBlock(9, 6, 8, t.water(2));
          t.world.setBlock(8, 12, 8, t.water(16));
        } else if (!removed && time >= 660) {
          removed = true;
          t.world.setBlock(9, 6, 8, AIR);
        }
      },
    );
    expect(below).toBeGreaterThan(0);
  });

  test("une eau du même niveau arrivée où une part a disparu se voit", () => {
    const t = cliff(3);
    t.world.setBlock(8, 4, 8, t.water(16));
    let landed = false;
    let since: number | undefined;
    let checked = 0;
    play(
      t,
      5000,
      (time) => {
        if (since === undefined || time < since + 60 || time > since + 150) return;
        expect(t.flaque().length, "l'écoulement vit encore").toBeGreaterThan(0);
        expect(t.registry.get(t.world.getBlock(9, 1, 8)).fluid?.level).toBe(2);
        expect(t.faces().get("9,1,8"), `à ${time}`).toBe(true);
        checked++;
      },
      (time) => {
        const level = t.registry.get(t.world.getBlock(9, 1, 8)).fluid?.level ?? 0;
        if (level === 2) landed = true;
        else if (landed && since === undefined) {
          since = time;
          t.world.setBlock(9, 1, 8, t.water(2));
        }
      },
    );
    expect(checked).toBeGreaterThan(0);
  });
});

describe("rideau et nappe du pied", () => {
  type Point = [number, number, number];
  interface Triangle {
    points: Point[];
    normals: Point[];
    color: string;
  }

  /** Triangles du maillage animé avec leurs normales et leur couleur. */
  function detailed(t: Screen): Triangle[] {
    const mesh = (t.renderer as unknown as { puddles: { mesh: THREE.Mesh | null }[] }).puddles[0]!.mesh;
    if (!mesh?.visible) return [];
    const g = mesh.geometry;
    const [at, normal, color] = ["position", "normal", "color"].map((n) => g.getAttribute(n).array as Float32Array) as [Float32Array, Float32Array, Float32Array];
    const index = g.index!.array;
    const offset = [mesh.position.x, mesh.position.y, mesh.position.z];
    return Array.from({ length: g.drawRange.count / 3 }, (_, f) => {
      const ids = [0, 1, 2].map((v) => index[f * 3 + v]!);
      return {
        points: ids.map((i) => [0, 1, 2].map((a) => at[i * 3 + a]! + offset[a]!) as Point),
        normals: ids.map((i) => [normal[i * 3]!, normal[i * 3 + 1]!, normal[i * 3 + 2]!] as Point),
        color: [0, 1, 2, 3].map((c) => color[ids[0]! * 4 + c]!.toFixed(4)).join(),
      };
    });
  }

  /** Nombre de morceaux : des triangles qui partagent un sommet se tiennent. */
  function pieces(triangles: readonly Triangle[]): number {
    const parent = new Map<string, string>();
    const root = (k: string): string => {
      while (parent.get(k) !== k) k = parent.get(k)!;
      return k;
    };
    for (const tri of triangles) {
      const keys = tri.points.map((p) => p.map((v) => v.toFixed(3)).join());
      for (const k of keys) if (!parent.has(k)) parent.set(k, k);
      for (const k of keys.slice(1)) parent.set(root(k), root(keys[0]!));
    }
    return new Set([...parent.keys()].map(root)).size;
  }

  /** Vrai si (x, z) est dans la projection d'un des triangles. */
  const under = (triangles: readonly Triangle[], x: number, z: number): boolean =>
    triangles.some(({ points }) => {
      const sides = points.map((a, i) => {
        const b = points[(i + 1) % 3]!;
        return (b[0] - a[0]) * (z - a[2]) - (b[2] - a[2]) * (x - a[0]);
      });
      return sides.every((s) => s >= -1e-9) || sides.every((s) => s <= 1e-9);
    });

  const flat = (t: Triangle) => Math.abs(t.points[0]![1] - t.points[1]![1]) < 1e-5 && Math.abs(t.points[0]![1] - t.points[2]![1]) < 1e-5;
  /** Composante verticale du sens géométrique. */
  const up = ({ points: [a, b, c] }: Triangle) => (b![2] - a![2]) * (c![0] - a![0]) - (b![0] - a![0]) * (c![2] - a![2]);

  test.each([
    ["bord droit", (x: number) => x <= 8],
    ["angle", (x: number, z: number) => x <= 8 && z <= 8],
    ["pilier", (x: number, z: number) => x === 8 && z === 8],
  ])("%s : un seul rideau, une seule nappe, même teinte, sans face intérieure ni saut", (_, solid) => {
    const t = screen();
    for (let y = 1; y <= 4; y++) for (let z = 5; z <= 11; z++) for (let x = 5; x <= 11; x++) if (solid(x, z)) t.world.setBlock(x, y, z, t.stone);
    t.world.setBlock(8, 5, 8, t.water(16));
    /** Au-dessus du palier : c'est la flaque ; sinon le rideau ou la nappe du pied. */
    const onLedge = ({ points }: Triangle) => solid(Math.floor((points[0]![0] + points[1]![0] + points[2]![0]) / 3), Math.floor((points[0]![2] + points[1]![2] + points[2]![2]) / 3));
    let front = Infinity;
    let extent: number | undefined;
    let curtains = 0;
    let feet = 0;
    const colors = new Set<string>();
    play(t, 6000, (time) => {
      const triangles = detailed(t);
      const outside = triangles.filter((tri) => !onLedge(tri));
      // Le pan du rideau a des normales relevées et le dessous de son front regarde vers le bas ; la nappe, des normales droites ou à plat.
      const hung = (tri: Triangle) => tri.normals.some((n) => n[1] < 0 || (n[1] > 0.01 && n[1] < 0.999));
      // Sous le dessus du palier : les parois de la flaque, là-haut, ne sont pas la nappe.
      const foot = outside.filter((tri) => !hung(tri) && tri.points.every((p) => p[1] < 1.2));
      const curtain = outside.filter(hung);
      for (const tri of triangles.filter(flat)) {
        // Le dessous du front du rideau, à toute hauteur, regarde vers le bas.
        if (tri.normals.some((n) => n[1] < 0)) {
          expect(up(tri), `dessous à l'envers à ${time}`).toBeLessThan(1e-9);
          continue;
        }
        expect(up(tri), `dessus à l'envers à ${time}`).toBeGreaterThan(-1e-9);
        if (tri.normals[0]![1] > 0.999) colors.add(tri.color);
      }
      if (curtain.length > 0) {
        curtains++;
        expect(pieces(curtain), `rideau à ${time}`).toBe(1);
        // Le bas : par colonne de sommets, sans écart entre voisines.
        const low = new Map<string, Point>();
        for (const p of curtain.flatMap((tri) => tri.points)) {
          const k = `${p[0].toFixed(3)},${p[2].toFixed(3)}`;
          if (p[1] < (low.get(k)?.[1] ?? Infinity)) low.set(k, p);
        }
        // Seul le pan du rideau, à 0,125 de la paroi, descend ; la lèvre, au ras du bord, ne compte pas.
        const gap = ([x, , z]: Point) => {
          let least = Infinity;
          for (let dx = 4; dx <= 12; dx++)
            for (let dz = 4; dz <= 12; dz++) if (solid(dx, dz)) least = Math.min(least, Math.hypot(Math.max(0, dx - x, x - dx - 1), Math.max(0, dz - z, z - dz - 1)));
          return least;
        };
        const bottoms = [...low.values()].filter((p) => Math.abs(gap(p) - SPILL.film) < 0.002);
        for (const a of bottoms)
          for (const b of bottoms) if (Math.hypot(a[0] - b[0], a[2] - b[2]) < 0.13) expect(Math.abs(a[1] - b[1]), `profil à ${time}`).toBeLessThan(0.2);
        const now = Math.min(...curtain.flatMap((tri) => tri.points.map((p) => p[1])));
        if (front !== Infinity) expect(front - now, `front à ${time}`).toBeLessThan(0.2);
        front = now;
      }
      if (foot.length === 0) return;
      feet++;
      expect(pieces(foot), `nappe à ${time}`).toBe(1);
      const tops = foot.filter(flat);
      // Une paroi qui a de l'eau des deux côtés serait intérieure.
      for (const tri of foot.filter((f) => !flat(f))) {
        const [x, z] = [0, 2].map((a) => tri.points.reduce((s, p) => s + p[a]!, 0) / 3) as [number, number];
        const [nx, , nz] = tri.normals[0]!;
        expect(under(tops, x + 0.03 * nx, z + 0.03 * nz) && under(tops, x - 0.03 * nx, z - 0.03 * nz), `paroi intérieure à ${time}`).toBe(false);
      }
      const most = Math.max(...foot.flatMap((tri) => tri.points.map((p) => Math.hypot(p[0] - 8.5, p[2] - 8.5))));
      if (extent !== undefined) expect(Math.abs(most - extent), `saut à ${time}`).toBeLessThan(0.2);
      extent = most;
    });
    expect(curtains).toBeGreaterThan(30);
    expect(feet).toBeGreaterThan(30);
    expect([...colors]).toHaveLength(1);
    expect(t.flaque()).toHaveLength(0);
  });

  test.each([
    ["bord droit", (x: number) => x <= 8, [[0, 9]]],
    ["angle", (x: number, z: number) => x <= 8 && z <= 8, [[0, 9], [2, 9]]],
    ["pilier", (x: number, z: number) => x === 8 && z === 8, [[0, 9], [0, 8], [2, 9], [2, 8]]],
  ] as [string, (x: number, z: number) => boolean, [number, number][]][])("%s : au bord, le rideau suit la flaque et le volume reste fermé", (_, solid, lines) => {
    const t = screen();
    for (let y = 1; y <= 4; y++) for (let z = 5; z <= 11; z++) for (let x = 5; x <= 11; x++) if (solid(x, z)) t.world.setBlock(x, y, z, t.stone);
    t.world.setBlock(8, 5, 8, t.water(16));
    const ledge = 5;
    /** Hauteur la plus haute de chaque point le long d'une ligne, et la courbe qui les joint. */
    const profile = (points: [number, number][]) => {
      const high = new Map<string, [number, number]>();
      for (const [u, y] of points) if (y > (high.get(u.toFixed(4))?.[1] ?? -Infinity)) high.set(u.toFixed(4), [u, y]);
      return [...high.values()].sort((a, b) => a[0] - b[0]);
    };
    const at = (curve: [number, number][], u: number): number => {
      const i = Math.max(1, curve.findIndex((p) => p[0] >= u - 1e-4));
      const [a, b] = [curve[i - 1]!, curve[i]!];
      return a[1] + ((b[1] - a[1]) * Math.min(1, Math.max(0, (u - a[0]) / (b[0] - a[0])))) ;
    };
    let joined = 0;
    play(t, 3000, (time) => {
      const triangles = detailed(t);
      for (const [axis, value] of lines) {
        const other = 2 - axis;
        const on = (p: Point) => Math.abs(p[axis]! - value) < 1e-4;
        const hung = (tri: Triangle) => tri.normals.some((n) => n[1] > 0.01 && n[1] < 0.999);
        /** Ligne du bord, sur les trois cases de la flaque et, à un angle, du côté de l'appui. */
        const near = (p: Point) => on(p) && p[1] > ledge - 1e-4 && p[1] < ledge + 0.9;
        const surface = profile(triangles.filter((tri) => !hung(tri) && tri.normals[0]![1] > 0.999 && tri.points[0]![1] > ledge + 1e-3 && tri.points[0]![1] < ledge + 0.9).flatMap((tri) => tri.points.filter(near).map((p): [number, number] => [p[other]!, p[1]])));
        if (surface.length < 2) continue;
        // Une face, paroi ou rideau, ferme le volume sous chaque point de la surface au bord.
        const faces = triangles.filter((tri) => !flat(tri) && tri.points.every((p) => Math.abs(p[axis]! - value) < SPILL.film + 1e-3));
        for (let i = 0; i + 1 < surface.length; i++) {
          const u = (surface[i]![0] + surface[i + 1]![0]) / 2;
          const height = at(surface, u) - ledge;
          if (height < 0.02 || surface[i + 1]![0] - surface[i]![0] > 0.3) continue;
          for (const y of [ledge + height * 0.15, ledge + height * 0.85])
            expect(
              faces.some(({ points }) => {
                const sides = points.map((a, k) => {
                  const b = points[(k + 1) % 3]!;
                  return (b[other]! - a[other]!) * (y - a[1]) - (b[1] - a[1]) * (u - a[other]!);
                });
                return sides.every((v) => v >= -1e-6) || sides.every((v) => v <= 1e-6);
              }),
              `trou au bord ${axis}=${value}, en ${u.toFixed(2)}, à ${time}`,
            ).toBe(true);
        }
        const curtain = profile(triangles.filter(hung).flatMap((tri) => tri.points.filter((p, i) => tri.normals[i]![1] > 0.999 && on(p) && p[1] > ledge - 1e-4).map((p): [number, number] => [p[other]!, p[1]])));
        if (curtain.length < 2 || time > 1000) continue;
        joined++;
        const wet = surface.filter(([, y]) => y > ledge + 0.01);
        expect(Math.abs(curtain[0]![0] - surface[0]![0]), `largeur à ${time}`).toBeLessThan(0.05);
        expect(Math.abs(curtain.at(-1)![0] - surface.at(-1)![0]), `largeur à ${time}`).toBeLessThan(0.05);
        for (const [u, y] of wet) expect(Math.abs(at(curtain, u) - y), `hauteur en ${u.toFixed(2)} à ${time}`).toBeLessThan(0.021);
      }
    });
    expect(joined).toBeGreaterThan(20);
  });

  test("au-delà de la taille de départ du maillage, tout reste dessiné", () => {
    const t = screen();
    const spots = [0, 5, 10, 15].flatMap((x) => [0, 5, 10].map((z) => [x, z] as const));
    for (const [x, z] of spots) for (let y = 1; y <= 2; y++) t.world.setBlock(x, y, z, t.stone);
    for (const [x, z] of spots) t.world.setBlock(x, 3, z, t.water(16));
    let most = 0;
    let low = 0;
    play(t, 1500, () => {
      const points = t.flaque().flat();
      most = Math.max(most, points.length);
      low = Math.max(low, spots.filter(([x, z]) => points.some((p) => Math.abs(p[0] - x - 0.5) < 1.6 && Math.abs(p[2] - z - 0.5) < 1.6 && p[1] < 1.2)).length);
    });
    expect(most).toBeGreaterThan(4096);
    expect(low).toBe(spots.length);
  });
});
