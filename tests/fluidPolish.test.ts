import { describe, expect, it } from "vitest";
import { createDefaultRegistry } from "../src/world/blocks";
import { FluidSim } from "../src/world/fluids";
import { createTerrain } from "../src/world/terrain";
import { World } from "../src/world/world";

/** Monde de test, horloge des fantômes calée sur la simulation (50 ms par pas). `gate` : vanne à casser, relative au centre du monde. */
function open(gate: readonly [number, number, number]) {
  const registry = createDefaultRegistry();
  const { generate, topology } = createTerrain({ seed: 1, profile: { kind: "test", faceChunks: 8 }, ores: [] }, registry);
  const world = new World(registry, generate);
  world.topology = topology;
  const c = topology.half;
  const sim = new FluidSim(world);
  let ticks = 0;
  world.ghostClock = () => ticks * 50;
  world.setBlock(c + gate[0], gate[1], c + gate[2], 0);
  const levelOf = (id: number) => registry.get(id).fluid?.level ?? 0;
  return {
    sim,
    step: (n: number, each?: () => void) => {
      for (let i = 0; i < n; i++) {
        ticks++;
        sim.step();
        each?.();
      }
    },
    level: (x: number, y: number, z: number) => levelOf(world.getBlock(c + x, y, c + z)),
    shown: (x: number, y: number, z: number) => levelOf(world.shownBlock(c + x, y, c + z)),
    close: () => world.setBlock(c + gate[0], gate[1], c + gate[2], registry.require("base:stone")),
  };
}

describe("cascade une fois son bassin d'arrivée plein", () => {
  it("le niveau du canal, en haut, reste stable", () => {
    const t = open([24, 28, 7]);
    t.step(600);
    const seen = new Set<number>();
    t.step(400, () => seen.add(t.level(22, 28, 7)));
    expect([...seen]).toHaveLength(1);
    expect([...seen][0]).toBeGreaterThan(0);
  });

  it("le pied de la chute reste dessiné sans clignoter", () => {
    const t = open([24, 28, 7]);
    t.step(600);
    const seen = new Set<number>();
    t.step(400, () => seen.add(t.shown(21, 25, 7)));
    expect([...seen]).toHaveLength(1);
    expect([...seen][0]).toBeGreaterThan(0);
  });

  it("l'eau gardée au pied de la chute disparaît quand la chute s'arrête", () => {
    const t = open([24, 28, 7]);
    t.step(600);
    t.close();
    t.step(600);
    for (let y = 25; y <= 27; y++) expect(t.level(21, y, 7)).toBe(0);
    expect(t.sim.volumeAt(21, 25, 7)).toBe(0);
  });
});
