import { createDefaultRegistry, type BlockRegistry } from "../../src/world/blocks";

/**
 * Registre pour les tests de l'ancien moteur (lave, fluides des mods) : son fluide de viscosité 1 est `base:water` privé de la nappe,
 * pour garder les mondes et les scénarios écrits avec ces noms de blocs.
 */
export function oldWaterRegistry(): BlockRegistry {
  const registry = createDefaultRegistry();
  delete registry.fluidDef("base:water")!.sheet;
  return registry;
}
