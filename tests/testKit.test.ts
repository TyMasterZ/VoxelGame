import { describe, expect, it } from "vitest";
import { Game } from "../src/game";
import { applyTestKit } from "../src/testKit";
import { Bounded } from "../src/world/bounded";
import { createDefaultRegistry, FLUID_LEVELS } from "../src/world/blocks";
import { createTestGenerator } from "../src/world/testWorld";
import { withBedrockFloor } from "../src/world/worldgen";
import { World } from "../src/world/world";

function make() {
  const registry = createDefaultRegistry();
  const bounded = new Bounded(32);
  const world = new World(registry, withBedrockFloor(registry, createTestGenerator(registry, bounded.half, bounded.half)));
  world.topology = bounded;
  const game = new Game(world, bounded.half + 0.5, bounded.half + 10.5);
  return { registry, world, game };
}

describe("barre d'objets du monde de test", () => {
  it("terre, source d'eau infinie, bloc d'eau et canal dans les quatre premiers emplacements", () => {
    const { registry, game } = make();
    applyTestKit(game);
    const names = [0, 1, 2, 3].map((i) => registry.get(game.inventory.slots[i]!.id).name);
    expect(names).toEqual(["base:dirt", "base:water_source", "base:water_16", "base:canal"]);
    expect(registry.get(game.inventory.slots[2]!.id).fluid).toEqual({ fluid: "base:water", level: FLUID_LEVELS });
  });

  it("poser ne consomme rien, casser ne ramasse rien", () => {
    const { world, game } = make();
    applyTestKit(game);
    // Vise le sol devant le joueur : poser trois fois de suite ne change pas la pile.
    game.player.pitch = -1.2;
    game.updateTarget();
    expect(game.target).not.toBeNull();
    const before = game.inventory.slots[0]!.count;
    for (let i = 0; i < 3; i++) {
      game.placeTarget();
      game.updateTarget();
    }
    expect(game.inventory.slots[0]!.count).toBe(before);
    const t = game.target!;
    game.breakTarget();
    expect(game.inventory.slots.filter((s) => s !== null).length).toBe(4);
    expect(world.getBlock(t.x, t.y, t.z)).toBe(0); // le bloc visé est bien cassé
  });
});
