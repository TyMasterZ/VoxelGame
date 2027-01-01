import { afterEach, describe, expect, test, vi } from "vitest";
import { AIR, createDefaultRegistry } from "../src/world/blocks";
import { morphed, slid, type FluidMotion } from "../src/render/fluidFront";
import { CHUNK_SIZE } from "../src/world/chunk";
import { newProfile } from "../src/world/profile";
import { createTerrain } from "../src/world/terrain";
import { GROUND as G, heightIn, stage } from "./helpers/watertight";

type Stage = ReturnType<typeof stage>;
interface Scene {
  build(t: Stage, source: number): void;
  go(t: Stage, source: number, block: number): void;
  /** Durée de l'écoulement, puis du retrait (ms d'eau). */
  ms: number;
  stop?(t: Stage): void;
  /** Part des images où un petit bord libre passager est toléré, et sa longueur (cases). */
  share?: number;
  most?: number;
}

const O = 16;
const scenes: Record<string, Scene> = {
  "sol plat": { build() {}, go: (t, source) => void t.world.setBlock(O, G, O, source), ms: 2500, stop: (t) => void t.world.setBlock(O, G, O, AIR) },
  "encoche d'un bassin": {
    build(t, source) {
      t.box(O - 6, G, O - 3, O + 6, G, O + 3, t.stone);
      t.box(O - 1, G, O - 1, O + 1, G, O + 1, source);
    },
    go: (t) => void t.world.setBlock(O - 2, G, O, AIR),
    ms: 1500,
  },
  "canal d'une case": {
    build(t) {
      t.box(O - 5, G, O - 1, O + 5, G, O + 1, t.stone);
      t.box(O - 4, G, O, O + 4, G, O, AIR);
    },
    go: (t, source) => void t.world.setBlock(O - 3, G, O, source),
    ms: 2000,
    stop: (t) => void t.world.setBlock(O - 3, G, O, AIR),
  },
  escalier: {
    build(t) {
      for (let i = 0; i < 4; i++) t.box(O - 4, G, O - 6, O + 4, G + 3 - i, O - 3 + i, t.stone);
    },
    go: (t, source) => void t.world.setBlock(O, G + 4, O - 4, source),
    ms: 4000,
    stop: (t) => void t.world.setBlock(O, G + 4, O - 4, AIR),
    share: 0.1,
    most: 0.75,
  },
  "escalier large": {
    build(t) {
      for (let i = 0; i < 4; i++) t.box(O - 6, G, O - 6, O + 6, G + 3 - i, O - 3 + i, t.stone);
    },
    go: (t, source) => t.box(O - 1, G + 4, O - 4, O + 1, G + 4, O - 4, source),
    ms: 4000,
    stop: (t) => t.box(O - 1, G + 4, O - 4, O + 1, G + 4, O - 4, AIR),
    most: 0.45,
  },
  "escalier en angle": {
    build(t) {
      for (let i = 0; i < 4; i++) t.box(O - 6, G, O - 6, O - 2 + i, G + 3 - i, O - 2 + i, t.stone);
    },
    go: (t, source) => void t.world.setBlock(O - 3, G + 4, O - 3, source),
    ms: 4000,
    stop: (t) => void t.world.setBlock(O - 3, G + 4, O - 3, AIR),
    share: 0.1,
    most: 0.85,
  },
  "escalier court": {
    build(t) {
      for (let i = 0; i < 2; i++) t.box(O - 4, G, O - 6, O + 4, G + 1 - i, O - 2 + i, t.stone);
    },
    go: (t, source) => void t.world.setBlock(O, G + 2, O - 3, source),
    ms: 4000,
    stop: (t) => void t.world.setBlock(O, G + 2, O - 3, AIR),
    share: 0.1,
    most: 1.05,
  },
  "angle d'une falaise": {
    build(t) {
      t.box(O - 6, G, O - 6, O, G + 2, O, t.stone);
    },
    go: (t, source) => void t.world.setBlock(O - 2, G + 3, O - 1, source),
    ms: 3500,
    stop: (t) => void t.world.setBlock(O - 2, G + 3, O - 1, AIR),
  },
  "bloc versé au bord d'une marche": {
    build(t) {
      t.box(O - 4, G, O - 4, O, G, O + 4, t.stone);
    },
    go: (t, _source, block) => void t.world.setBlock(O, G + 1, O, block),
    ms: 5000,
  },
  "bloc versé en haut d'un escalier": {
    build(t) {
      for (let i = 0; i < 4; i++) t.box(O - 5, G, O - 6, O + 5, G + 3 - i, O - 3 + i, t.stone);
    },
    go: (t, _source, block) => void t.world.setBlock(O, G + 4, O - 3, block),
    ms: 7000,
  },
  "bloc versé sur un escalier en angle": {
    build(t) {
      for (let i = 0; i < 4; i++) t.box(O - 6, G, O - 6, O - 2 + i, G + 3 - i, O - 2 + i, t.stone);
    },
    go: (t, _source, block) => void t.world.setBlock(O - 2, G + 4, O - 2, block),
    ms: 7000,
  },
  "bloc versé au bord d'une falaise": {
    build(t) {
      t.box(O - 5, G, O - 5, O + 5, G + 3, O, t.stone);
    },
    go: (t, _source, block) => void t.world.setBlock(O, G + 4, O, block),
    ms: 7000,
  },
  "bloc versé dans un couloir": {
    build(t) {
      t.box(O - 7, G, O - 1, O + 7, G + 1, O - 1, t.stone);
      t.box(O - 7, G, O + 1, O + 7, G + 1, O + 1, t.stone);
    },
    go: (t, _source, block) => void t.world.setBlock(O, G, O, block),
    ms: 4000,
  },
  "bloc versé dans un angle": {
    build(t) {
      t.box(O - 5, G, O - 1, O + 5, G + 1, O - 1, t.stone);
      t.box(O - 1, G, O, O - 1, G + 1, O + 5, t.stone);
    },
    go: (t, _source, block) => void t.world.setBlock(O, G, O, block),
    ms: 4000,
  },
};

describe("eau et lave sans vide", () => {
  afterEach(() => void vi.restoreAllMocks());

  test.each([
    ...Object.keys(scenes).map((name) => ["base:water", name] as const),
    ["base:lava", "encoche d'un bassin"] as const,
    ["base:lava", "canal d'une case"] as const,
    ["base:lava", "escalier"] as const,
    ["base:lava", "escalier court"] as const,
    ["base:lava", "bloc versé en haut d'un escalier"] as const,
  ])("%s, %s : fermé pendant l'écoulement, au retrait et au repos", (fluid, name) => {
    const scene = scenes[name]!;
    const t = stage();
    const pace = fluid === "base:lava" ? 4 : 1;
    const wait = (ms: number, watched: boolean) => {
      const open: string[] = [];
      let shots = 0;
      for (let at = 0; at < ms * pace; at += 25) {
        t.frame(25);
        if (!watched || at % (100 * pace) !== 0) continue;
        shots++;
        const gaps = t.gaps(false, 0.03);
        const length = gaps.reduce((sum, g) => sum + g.length, 0);
        expect(length, `${at} ms : ${gaps[0]?.kind} en ${gaps[0] && [gaps[0].x, gaps[0].y, gaps[0].z].map((v) => v.toFixed(2)).join(", ")}`).toBeLessThanOrEqual(scene.most ?? 0.35);
        if (length > 0.35) open.push(`${at} ms`);
        // Le même maillage, une fois son mouvement fini.
        if (at % (400 * pace) === 0) expect(t.gaps(true, 0.03), `au repos, ${at} ms`).toEqual([]);
      }
      expect(open.length / Math.max(1, shots), open.join(", ")).toBeLessThanOrEqual(scene.share ?? 0.05);
    };
    const source = t.registry.fluidBlock(fluid, "source");
    scene.build(t, source);
    wait(1500, false);
    scene.go(t, source, t.registry.fluidBlock(fluid, 16));
    wait(scene.ms, true);
    if (!scene.stop) return;
    wait(1500, false);
    scene.stop(t);
    wait(scene.ms, true);
  }, 60_000);

  test("au coin d'une marche, un pan d'angle relie les deux pentes au lieu d'un creux", () => {
    const t = stage();
    scenes["escalier"]!.build(t, 0);
    t.world.setBlock(O, G + 4, O - 4, t.registry.fluidBlock("base:water", "source"));
    for (let at = 0; at < 7000; at += 25) t.frame(25);
    // Le coin de la dernière marche est en (O + 5, O + 1) : vu d'en haut, l'eau y descend sans paroi verticale jusqu'à la nappe.
    const near = (v: number, at: number) => Math.abs(v - at) < 0.02;
    const walls = t.shown(true).filter((tri) => [0, 3, 6].every((i) => near(tri[i]!, O + 5)) && [0, 3, 6].every((i) => tri[i + 2]! > O + 0.98 && tri[i + 2]! < O + 2.02 && tri[i + 1]! > G + 0.98));
    expect(walls).toEqual([]);
    const slopes = t.shown(true).filter((tri) => [0, 3, 6].some((i) => near(tri[i]!, O + 5) && tri[i + 1]! > G + 1.02 && tri[i + 1]! < G + 2.02 && near(tri[i + 2]!, O + 1)) && [0, 3, 6].every((i) => tri[i]! > O + 4.98 && tri[i + 2]! > O + 0.98));
    expect(slopes).toHaveLength(2);
    expect(t.gaps(true, 0.03)).toEqual([]);
  });

  test("sur un escalier, la pente a l'épaisseur de l'eau : mince pour une flaque, pleine pour une source", () => {
    /** Épaisseur de l'eau au nez de chaque marche, au milieu de l'escalier, au plus haut de l'écoulement. */
    const noses = (id: (t: Stage) => number, ms: number) => {
      const t = stage();
      scenes["escalier large"]!.build(t, 0);
      t.box(O - 1, G + 4, O - 3, O + 1, G + 4, O - 3, id(t));
      const most = [0, 0, 0];
      for (let at = 0; at < ms; at += 50) {
        t.frame(50);
        if (at % 250 !== 0) continue;
        for (const tri of t.shown(true)) for (let i = 0; i < 9; i += 3) {
          if (!tri.kind!.endsWith("dessus") || Math.abs(tri[i]! - O) > 0.01) continue;
          [1, 2, 3].forEach((n, j) => {
            const h = tri[i + 1]! - (G + 4 - n);
            if (Math.abs(tri[i + 2]! - (O - 2 + n)) < 0.01 && h < 1.01) most[j] = Math.max(most[j]!, h);
          });
        }
      }
      vi.restoreAllMocks();
      return most;
    };
    const puddle = noses((t) => t.registry.fluidBlock("base:water", 16), 5000);
    const stream = noses((t) => t.registry.fluidBlock("base:water", "source"), 5000);
    for (const h of puddle) {
      expect(h).toBeGreaterThan(0.05);
      expect(h).toBeLessThan(0.3);
    }
    for (const h of stream) expect(h).toBeGreaterThan(0.8);
  });

  test("une chute mince à cheval sur des chunks superposés et voisins est fermée une fois arrivée, et quand elle s'arrête", () => {
    const t = stage();
    t.box(O - 5, G, O - 5, O + 5, G + 11, O, t.stone);
    const watch = (ms: number) => {
      for (let at = 0; at < ms; at += 25) {
        t.frame(25);
        if (at % 400 === 0) expect(t.gaps(true, 0.03), `${at} ms`).toEqual([]);
      }
    };
    t.world.setBlock(O, G + 12, O - 2, t.registry.fluidBlock("base:water", "source"));
    watch(5000);
    t.world.setBlock(O, G + 12, O - 2, AIR);
    watch(4000);
  }, 60_000);

  test("le haut d'une chute mince qui sèche descend à plat, même à côté d'une colonne plus haute", () => {
    const t = stage();
    t.box(O - 5, G, O - 5, O + 5, G + 5, O, t.stone);
    t.world.setBlock(O, G + 6, O - 3, t.registry.fluidBlock("base:water", "source"));
    for (let at = 0; at < 5000; at += 50) t.frame(50);
    t.world.setBlock(O, G + 6, O - 3, AIR);
    const heights = new Set<number>();
    for (let at = 0; at < 3000; at += 50) {
      t.frame(50);
      for (const tri of t.shown()) {
        const ys = [tri[1]!, tri[4]!, tri[7]!];
        // Dessus de la chute : ni ses parois, verticales, ni les nappes du haut et du pied.
        const upright = Math.abs((tri[3]! - tri[0]!) * (tri[8]! - tri[2]!) - (tri[5]! - tri[2]!) * (tri[6]! - tri[0]!)) < 1e-4;
        if (upright || Math.min(...ys) < G + 1.2 || Math.max(...ys) > G + 5.5 || Math.min(tri[2]!, tri[5]!, tri[8]!) < O + 0.99) continue;
        expect(Math.max(...ys) - Math.min(...ys), `${at} ms`).toBeLessThan(0.01);
        heights.add(Math.round(ys[0]! * 10));
      }
    }
    expect(heights.size).toBeGreaterThan(5);
  });

  test("du haut d'une falaise, la chute a l'épaisseur de l'eau, et la garde quand on la coupe", () => {
    /** Avancée de la chute devant la paroi, au milieu de sa hauteur, à chaque relevé où elle s'y trouve. */
    const depths = (id: (t: Stage) => number, z: number, ms: number, cut = false) => {
      const t = stage();
      t.box(O - 5, G, O - 5, O + 5, G + 5, O, t.stone);
      const out: number[] = [];
      const watch = (time: number) => {
        for (let at = 0; at < time; at += 50) {
          t.frame(50);
          if (at % 100 !== 0) continue; // entre les battements aussi : rien ne s'évase pendant un mouvement
          let most = 0;
          for (const tri of t.shown()) for (let i = 0; i < 9; i += 3) if (tri[i + 1]! > G + 1.5 && tri[i + 1]! < G + 4.5) most = Math.max(most, tri[i + 2]! - (O + 1));
          if (most > 0) out.push(most);
        }
      };
      t.world.setBlock(O, G + 6, z, id(t));
      watch(ms);
      if (cut) {
        out.length = 0;
        t.world.setBlock(O, G + 6, z, AIR);
        watch(ms);
      }
      vi.restoreAllMocks();
      return out;
    };
    const source = (t: Stage) => t.registry.fluidBlock("base:water", "source");
    const [puddle, near, far, drying] = [depths((t) => t.registry.fluidBlock("base:water", 16), O, 5000), depths(source, O, 4000), depths(source, O - 3, 4000), depths(source, O - 3, 4000, true)];
    expect(Math.max(...puddle)).toBeLessThan(0.35);
    expect(Math.min(...puddle)).toBeGreaterThanOrEqual(0.1);
    expect(Math.max(...near)).toBeCloseTo(1);
    expect(Math.max(...far)).toBeLessThan(0.75);
    expect(Math.max(...far)).toBeGreaterThan(Math.max(...puddle));
    // En séchant, elle ne redevient jamais une colonne pleine.
    expect(drying.length).toBeGreaterThan(0);
    expect(Math.max(...drying)).toBeLessThanOrEqual(Math.max(...far) + 1e-6);
  });

  test.each(["bloc versé en haut d'un escalier", "bloc versé sur un escalier en angle", "bloc versé au bord d'une marche"])("%s : en séchant, l'eau ne remonte jamais d'un coup", (name) => {
    const t = stage();
    scenes[name]!.build(t, 0);
    for (let at = 0; at < 1500; at += 25) t.frame(25);
    scenes[name]!.go(t, 0, t.registry.fluidBlock("base:water", 16));
    const spots = Array.from({ length: 100 }, (_, i) => [O - 5 + (i % 10) + 0.47, O - 4 + Math.floor(i / 10) + 0.53] as const);
    let before: (number | undefined)[] = [];
    const jumps: string[] = [];
    for (let at = 0; at < 5000; at += 25) {
      t.frame(25);
      const tops = t.shown().filter((tri) => tri.kind!.endsWith("dessus"));
      const now = spots.map(([x, z]) => tops.reduce<number | undefined>((most, tri) => {
        const h = heightIn(tri, x, z);
        return h === undefined || (most !== undefined && most >= h) ? most : h;
      }, undefined));
      // Le bloc qui vient d'être posé change de forme pendant ses premiers instants.
      if (at > 700) now.forEach((h, i) => {
        const was = before[i];
        if (h !== undefined && was !== undefined && h - was > 0.3) jumps.push(`${at} ms en ${spots[i]!.join(", ")} : ${was.toFixed(2)} -> ${h.toFixed(2)}`);
      });
      before = now;
    }
    expect(jumps).toEqual([]);
  });

  // Des marches droites, en biais et dans un angle rentrant, dont une à la limite de deux chunks superposés (y = 48).
  test.each([
    [[526, 45, 788], 0],
    [[490, 50, 762], 0],
    [[470, 52, 727], 2],
  ] as const)("rivière vue de %j : ses marches sont des pentes, sans vide ni paroi", (eye, falls) => {
    const { generate, topology, openSources } = createTerrain({ seed: 3, profile: newProfile("bounded", 64), ores: [] }, createDefaultRegistry());
    const t = stage({ generate, topology, openSources: openSources!, eye });
    const close = (x: number, z: number) => Math.hypot(x - eye[0], z - eye[2]) < 22;
    let worst = 0;
    for (let at = 0; at < 10_000; at += 25) {
      t.frame(25);
      if (at < 4000 && at % 200 === 0) worst = Math.max(worst, t.gaps(false, 0.03).filter((g) => close(g.x, g.z)).reduce((sum, g) => sum + g.length, 0));
    }
    // Une chute de deux blocs montre un instant, en arrivant, la tranche de l'eau derrière elle.
    expect(worst).toBeLessThanOrEqual(falls > 0 ? 1.5 : 0.75);
    expect(t.gaps(true, 0.03).filter((g) => close(g.x, g.z))).toEqual([]);
    // Seule une vraie chute, de deux blocs ou plus, a des parois.
    const walls = new Set(t.shown(true).filter((tri) => tri.kind!.endsWith("paroi")).map((tri) => [0, 1, 2].map((a) => Math.floor((tri[a]! + tri[a + 3]! + tri[a + 6]!) / 3))).filter(([x, , z]) => close(x!, z!)).map(String));
    expect(walls.size, [...walls].join(" ")).toBe(falls);
  }, 60_000);

  test("à la limite de deux chunks, le bord mémorisé est là où l'écran le montre", () => {
    const t = stage();
    const water = t.registry.fluidBlock("base:water", "source");
    const motionOf = (cx: number, cz: number) => (t.renderer as unknown as { motionOf(cx: number, cy: number, cz: number): FluidMotion | undefined }).motionOf(cx, 0, cz);
    let [checked, off] = [0, 0];
    const watch = (ms: number) => {
      for (let at = 0; at < ms; at += 25) {
        t.frame(25);
        const now = t.now() / 1000;
        const corners = new Set<string>();
        const place = (x: number, y: number, z: number) => [x, y, z].map((v) => Math.round(v * 50)).join();
        const near = (x: number, y: number, z: number) => [-1, 0, 1].some((a) => [-1, 0, 1].some((b) => [-1, 0, 1].some((c) => corners.has([Math.round(x * 50) + a, Math.round(y * 50) + b, Math.round(z * 50) + c].join()))));
        for (const tri of t.shown()) for (let i = 0; i < 9; i += 3) corners.add(place(tri[i]!, tri[i + 1]!, tri[i + 2]!));
        for (const [cx, cz] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const)
          for (const e of motionOf(cx, cz)?.edges ?? []) {
            if (!e.a || now - e.a.birth > 0.2) continue;
            const [dx, dz] = slid(e.a, now);
            checked++;
            if (!near(e.ax + dx + cx * CHUNK_SIZE, morphed(e.a, now), e.az + dz + cz * CHUNK_SIZE)) off++;
          }
      }
    };
    watch(1500);
    t.world.setBlock(O - 2, G, O - 1, water);
    watch(2500);
    t.world.setBlock(O - 2, G, O - 1, AIR);
    watch(2500);
    expect(checked).toBeGreaterThan(500);
    expect(off / checked, `${off} sur ${checked}`).toBeLessThan(0.01);
  });
});
