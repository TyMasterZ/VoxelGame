import { describe, expect, it } from "vitest";
import { createDefaultRegistry } from "../src/world/blocks";
import { FluidSim } from "../src/world/fluids";
import { meshChunk } from "../src/world/mesher";
import { GHOST_MS, World } from "../src/world/world";

/** Monde vide où l'on pose des blocs, et la surface des fluides dessinée par un chunk (coordonnées du monde). */
function drawn(place: (set: (x: number, y: number, z: number, block: string) => void) => void) {
  const registry = createDefaultRegistry();
  const world = new World(registry, () => {});
  place((x, y, z, block) => world.setBlock(x, y, z, registry.require(block)));
  return (cx: number) => {
    const f = meshChunk(world, world.getChunk(cx, 0, 0)).fluid!;
    const vertices = Array.from({ length: f.positions.length / 3 }, (_, i) => ({
      x: f.positions[i * 3]! + cx * 16,
      y: f.positions[i * 3 + 1]!,
      z: f.positions[i * 3 + 2]!,
      nx: f.normals[i * 3]!,
      ny: f.normals[i * 3 + 1]!,
      nz: f.normals[i * 3 + 2]!,
    }));
    return {
      /** Surface de la case (x, z) : hauteurs distinctes de ses coins à l'abscisse `at`, au-dessus de `low`. */
      face: (x: number, z: number, at: number, low: number) => {
        const tops = vertices.filter((v) => v.ny === 1);
        for (let i = 0; i < tops.length; i += 4) {
          const quad = tops.slice(i, i + 4);
          if (quad.every((v) => v.x >= x && v.x <= x + 1 && v.z >= z && v.z <= z + 1 && v.y >= low && v.y < low + 1)) return [...new Set(quad.filter((v) => v.x === at).map((v) => v.y))];
        }
        return [];
      },
      /** Hauteurs de la surface au coin (x, z), entre les hauteurs `low` et `low + 1`. */
      top: (x: number, z: number, low: number) => [...new Set(vertices.filter((v) => v.ny === 1 && v.x === x && v.z === z && v.y >= low && v.y < low + 1).map((v) => v.y))],
      vertices,
    };
  };
}

/** Lit de x0 à `outlet` - 1, posé sur la pierre, puis la sortie au-dessus d'un bassin (`below`) large de 3 cases. */
const bed = (outlet: number, below: string) => (set: (x: number, y: number, z: number, block: string) => void) => {
  for (let z = 3; z <= 7; z++) {
    for (let x = outlet - 4; x <= outlet + 4; x++) set(x, 0, z, "base:stone");
    for (let x = outlet - 4; x < outlet; x++) set(x, 1, z, "base:stone");
    for (let x = outlet; x <= outlet + 4; x++) set(x, 1, z, below);
  }
  for (let x = outlet - 3; x <= outlet; x++) set(x, 2, 5, "base:water_4");
  for (let x = outlet - 3; x < outlet; x++) for (const z of [4, 6]) set(x, 2, z, "base:water_4"); // le cours a 3 cases de large
};

describe("pente à la sortie d'un cours d'eau", () => {
  for (const [name, below] of [["un bassin plein", "base:water_16"], ["un lac", "base:water_source"], ["un bassin en remplissage", "base:water_8"]] as const) {
    it(`vers ${name} : la surface descend au ras de ce qui est dessous, sans trou sur les côtés`, () => {
      const mesh = drawn(bed(8, below))(0);
      for (const z of [4, 5, 6]) {
        expect(mesh.face(7, z, 7, 2)).toEqual([2.25]); // l'amont garde la hauteur du lit
        expect(mesh.face(7, z, 8, 2)).toEqual([2]); // toute la largeur descend au ras du bord
      }
      for (const x of [8, 9]) expect(mesh.face(8, 5, x, 2)).toEqual([2]); // la sortie prolonge la surface du dessous
      // Les deux rives de la pente sont fermées par une paroi, du sol à la surface.
      for (const [z, nz] of [[4, -1], [7, 1]] as const) {
        const side = mesh.vertices.filter((v) => v.nz === nz && v.z === z && v.x >= 7 && v.x <= 8 && v.y >= 2).map((v) => `${v.x}:${v.y}`);
        expect(new Set(side)).toEqual(new Set(["7:2", "8:2", "7:2.25"]));
      }
    });
  }

  it("sur un bord de chunk : les deux chunks calculent les mêmes coins", () => {
    const mesh = drawn(bed(16, "base:water_source"));
    expect(mesh(0).face(15, 5, 15, 2)).toEqual([2.25]);
    expect(mesh(0).face(15, 5, 16, 2)).toEqual([2]);
    expect(mesh(1).face(16, 5, 16, 2)).toEqual([2]);
    expect(mesh(1).face(16, 5, 17, 2)).toEqual([2]);
  });

  it("contre une vitre, la surface reste plate", () => {
    const registry = createDefaultRegistry();
    registry.register({ name: "m:vitre", solid: true, transparent: true, top: 0, side: 0, bottom: 0 });
    const world = new World(registry, () => {});
    for (let x = 2; x <= 8; x++) for (let z = 2; z <= 8; z++) {
      const wall = x === 2 || x === 8 || z === 2 || z === 8;
      world.setBlock(x, 0, z, registry.require(wall ? "m:vitre" : "base:stone"));
      world.setBlock(x, 1, z, registry.require(wall ? "m:vitre" : "base:water_8"));
    }
    const f = meshChunk(world, world.getChunk(0, 0, 0)).fluid!;
    const tops = Array.from({ length: f.positions.length / 3 }, (_, i) => i).filter((i) => f.normals[i * 3 + 1] === 1).map((i) => f.positions[i * 3 + 1]);
    expect([...new Set(tops)]).toEqual([1.5]);
  });

  it("un sol retiré à deux cases du bord remaille aussi le chunk voisin", () => {
    const registry = createDefaultRegistry();
    const world = new World(registry, () => {});
    world.setBlock(14, 1, 5, registry.require("base:stone"));
    for (const x of [14, 15, 16]) world.setBlock(x, 2, 5, registry.require("base:water_4"));
    world.takeDirty();
    world.setBlock(14, 1, 5, 0);
    const keys = world.takeDirty();
    expect(keys).toContain("0,0,0");
    expect(keys).toContain("1,0,0");
  });

  it("une case qui commence à se mouiller ne fait pas sauter la surface de ses voisines", () => {
    const at = (level: number) => drawn((set) => {
      for (let x = 2; x <= 6; x++) for (let z = 4; z <= 6; z++) set(x, 0, z, "base:stone");
      for (let x = 2; x <= 4; x++) set(x, 1, 5, "base:water_10");
      if (level > 0) set(5, 1, 5, `base:water_${level}`);
    })(0).top(5, 5, 1)[0]!;
    expect(at(0) - at(1)).toBeLessThan(1 / 16);
  });

  it("colonne isolée et couche plane sur tout un bassin : inchangées", () => {
    const column = drawn((set) => {
      for (let y = 1; y <= 4; y++) set(5, y, 5, "base:water_4");
    })(0);
    for (const [x, z] of [[5, 5], [6, 5], [5, 6], [6, 6]] as const) expect(column.top(x, z, 4)).toEqual([4.25]);
    const layer = drawn((set) => {
      for (let z = 2; z <= 8; z++) for (let x = 2; x <= 8; x++) {
        const wall = x === 2 || x === 8 || z === 2 || z === 8;
        set(x, 1, z, wall ? "base:stone" : "base:water_16");
        set(x, 2, z, wall ? "base:stone" : "base:water_4");
      }
    })(0);
    for (let x = 3; x <= 8; x++) for (let z = 3; z <= 8; z++) expect(layer.top(x, z, 2)).toEqual([2.25]);
  });
});

describe("sortie d'un cours d'eau sur un lac", () => {
  it("elle reste mouillée et stable sans nappe sur le lac, puis se vide à la coupure", () => {
    const registry = createDefaultRegistry();
    const stone = registry.require("base:stone");
    const water = registry.require("base:water_source");
    const shore = 7; // plaine de pierre jusqu'à x = 6, lac de sources en contrebas à partir de x = 7
    const world = new World(registry, (chunk) => {
      for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
        const wy = chunk.cy * 16 + y;
        if (wy < 0) chunk.set(x, y, z, stone);
        else if (wy === 0) chunk.set(x, y, z, chunk.cx * 16 + x < shore ? stone : water);
      }
    });
    const sim = new FluidSim(world, 0);
    world.setBlock(0, 4, 0, water);
    const level = (x: number, z: number) => registry.get(world.getBlock(x, 1, z)).fluid?.level ?? 0;
    const overLake = () => {
      let n = 0;
      for (let z = -12; z <= 12; z++) for (let x = shore; x <= shore + 8; x++) if (level(x, z) > 0) n++;
      return n;
    };
    for (let i = 0; i < 400; i++) sim.step();
    const settled = level(shore, 0);
    expect(settled).toBeGreaterThan(0);
    expect(settled).toBeLessThanOrEqual(level(shore - 1, 0));
    for (let i = 0; i < 100; i++) {
      sim.step();
      expect(level(shore, 0)).toBe(settled);
      expect(overLake()).toBeLessThanOrEqual(3);
    }
    world.setBlock(0, 4, 0, 0);
    for (let i = 0; i < 400; i++) sim.step();
    expect(overLake()).toBe(0);
    expect(level(shore - 1, 0)).toBe(0);
  });
});

describe("chute qui frappe un bloc", () => {
  it("la colonne va jusqu'au bloc, sans case vide, puis tout se vide à la coupure", () => {
    const registry = createDefaultRegistry();
    const stone = registry.require("base:stone");
    const world = new World(registry, (chunk) => {
      if (chunk.cy === -1) for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) chunk.set(x, y, z, stone);
    });
    world.setBlock(2, 0, 2, stone); // l'obstacle, sous la chute
    const sim = new FluidSim(world, -100);
    world.setBlock(2, 5, 2, registry.require("base:water_source"));
    const wet = (y: number) => registry.get(world.getBlock(2, y, 2)).fluid !== undefined;
    for (let i = 0; i < 200; i++) sim.step();
    for (let i = 0; i < 100; i++) {
      sim.step();
      for (let y = 1; y <= 4; y++) expect(wet(y)).toBe(true);
    }
    world.setBlock(2, 5, 2, 0);
    for (let i = 0; i < 400; i++) sim.step();
    for (let y = 1; y <= 4; y++) expect(wet(y)).toBe(false);
  });
});

describe("canal qui se vide dans un trou", () => {
  it("la nappe recule d'un seul tenant, sans case sèche au milieu", () => {
    const registry = createDefaultRegistry();
    const stone = registry.require("base:stone");
    const world = new World(registry, () => {});
    // Canal fermé de 12 cases (x = 1 à 12), le trou à x = 0.
    for (let x = -1; x <= 13; x++) for (let z = 4; z <= 6; z++) for (let y = 0; y <= 1; y++) {
      if (y === 0 ? x >= 1 : z !== 5 || x === 13 || x === -1) world.setBlock(x, y, z, stone);
    }
    const sim = new FluidSim(world, -100);
    for (let x = 1; x <= 12; x++) world.setBlock(x, 1, 5, registry.require("base:water_10"));
    const level = (x: number) => registry.get(world.getBlock(x, 1, 5)).fluid?.level ?? 0;
    let drained = false;
    for (let i = 0; i < 600; i++) {
      sim.step();
      const levels = Array.from({ length: 12 }, (_, k) => level(k + 1));
      // Tant que le fond du canal a de quoi couler, toutes les cases jusqu'au trou restent mouillées.
      if (Math.max(...levels) >= 4) expect(levels, `pas ${i}`).not.toContain(0);
      else drained = true;
    }
    expect(drained).toBe(true);
  });
});

describe("ondulation non dessinée", () => {
  const make = () => {
    const registry = createDefaultRegistry();
    const world = new World(registry, () => {});
    let now = 1000;
    world.ghostClock = () => now;
    const put = (level: number) => world.setBlock(2, 1, 2, registry.require(`base:water_${level}`));
    world.setBlock(2, 0, 2, registry.require("base:stone"));
    const shown = () => registry.get(world.shownBlock(2, 1, 2)).fluid?.level;
    return { world, put, shown, wait: (ms: number) => (now += ms) };
  };

  it("une baisse juste après une montée garde le niveau dessiné, une vidange régulière non", () => {
    const t = make();
    t.put(8);
    t.put(10);
    t.put(8);
    expect(t.shown()).toBe(10);
    t.wait(GHOST_MS + 1);
    expect(t.shown()).toBe(8);
    t.put(6);
    expect(t.shown()).toBe(6);
  });
});
