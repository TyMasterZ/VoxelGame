import { expect, it } from "vitest";
import { createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { CHUNK_SIZE } from "../src/world/chunk";
import { FluidDisplay } from "../src/world/fluidDisplay";
import { FluidSim } from "../src/world/fluids";
import { World } from "../src/world/world";
/** Scénario de l'utilisateur : un bassin de sources, une cuve fermée à côté, on casse la cloison. */
it("pente fixe, puis colonne de haut en bas, puis sol, sans clignotement", () => {
  const registry = createDefaultRegistry();
  const stone = registry.require("base:stone");
  const world = new World(registry, (chunk) => {
    if (chunk.cy !== -1) return;
    for (let z = 0; z < CHUNK_SIZE; z++) for (let x = 0; x < CHUNK_SIZE; x++) chunk.set(x, CHUNK_SIZE - 1, z, stone);
  });
  const clock = { now: 0 };
  const display = new FluidDisplay(world, () => clock.now);
  const sim = new FluidSim(world);
  const src = registry.fluidBlock("base:water", "source");
  for (let y = 0; y <= 3; y++) for (let z = -1; z <= 2; z++) for (let x = -1; x <= 8; x++) world.setBlock(x, y, z, stone);
  for (let y = 0; y <= 1; y++) for (let z = 0; z <= 1; z++) for (let x = 0; x <= 3; x++) world.setBlock(x, y, z, src);
  for (let y = 0; y <= 2; y++) for (let z = 0; z <= 1; z++) for (let x = 5; x <= 7; x++) world.setBlock(x, y, z, 0);
  for (let y = 2; y <= 2; y++) for (let z = 0; z <= 1; z++) for (let x = 0; x <= 3; x++) world.setBlock(x, y, z, 0);
  const cells: [string, number, number, number][] = [["slope",4,1,0],["c1",5,1,0],["c0",5,0,0],["f1",6,0,0],["f2",7,0,0],["f3",5,0,1],["u1",6,1,0],["u2",5,1,1],["u3",7,1,0]];
  world.setBlock(4, 1, 0, 0); // on casse la cloison
  const shown = (x: number, y: number, z: number) => display.levelAt(x, y, z)?.level ?? 0;
  const fullAt: Record<string, number> = {};
  const slopeTimeline: string[] = [];
  const last: Record<string, number> = {};
  for (let i = 0; i < 400; i++) {
    clock.now += 0.05;
    sim.step();
    for (let k = 0; k < 4; k++) {
      clock.now += 0.0125;
      display.update(clock.now);
      for (const [name, x, y, z] of cells) {
        const s = shown(x, y, z);
        if (name === "slope" && clock.now > 0.8) { if (slopeTimeline.at(-1)?.split(":")[1] !== String(s)) slopeTimeline.push(clock.now.toFixed(2) + ":" + s); }
        if (name === "c1" || name === "c0") {
          expect(s).toBeGreaterThanOrEqual(last[name] ?? 0); // la colonne ne repart jamais en arrière
          last[name] = s;
        }
        if (s === FLUID_LEVELS && fullAt[name] === undefined) fullAt[name] = clock.now;
      }
    }
  }
  // La pente se forme puis ne bouge plus ; elle ne fait que remonter quand le niveau de la cuve s'équilibre.
  const levels = slopeTimeline.map((e) => Number(e.split(":")[1]));
  expect(levels.every((v, i) => i === 0 || v >= levels[i - 1]!)).toBe(true);
  const movedLate = slopeTimeline.filter((e) => { const at = Number(e.split(":")[0]); return at > 3 && at < 8; });
  expect(movedLate).toEqual([]); // une fois formée (≈ 2 s), la pente ne bouge plus pendant tout le remplissage de la colonne et du sol
  expect(fullAt.c1).toBeDefined();
  expect(fullAt.c0).toBeDefined();
  expect(fullAt.c1!).toBeLessThan(fullAt.c0!); // la colonne se remplit de haut en bas
  expect(shown(5, 1, 0)).toBe(FLUID_LEVELS);
  expect(shown(5, 0, 0)).toBe(FLUID_LEVELS);
  for (const [, x, y, z] of cells.slice(3, 6)) expect(clock.now).toBeGreaterThan(0), expect(shown(x, y, z)).toBeGreaterThan(0); // le sol se couvre ensuite
});
