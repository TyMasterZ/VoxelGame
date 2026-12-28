import type { Game } from "./game";
import { FLUID_LEVELS } from "./world/blocks";
import { MAX_STACK } from "./inventory";

/** Barre d'objets du monde de test : terre, source d'eau infinie, bloc d'eau, canal ; poser est illimité. */
export function applyTestKit(game: Game): void {
  const r = game.world.registry;
  const kit = [r.require("base:dirt"), r.fluidBlock("base:water", "source"), r.fluidBlock("base:water", FLUID_LEVELS), r.require("base:canal")];
  kit.forEach((id, i) => {
    game.inventory.slots[i] = { id, count: MAX_STACK };
  });
  game.inventory.revision++;
  game.infiniteBlocks = true;
}
