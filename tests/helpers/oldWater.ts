import { createDefaultRegistry, type BlockRegistry } from "../../src/world/blocks";

/**
 * Registre pour les tests de l'ancien moteur (fluides des mods) : ses fluides de viscosité 1 et 8 sont `base:water` et `base:lava` privés de la
 * nappe, pour garder les mondes et les scénarios écrits avec ces noms de blocs.
 */
export function oldWaterRegistry(): BlockRegistry {
  const registry = createDefaultRegistry();
  for (const name of ["base:water", "base:lava"]) delete registry.fluidDef(name)!.sheet;
  return registry;
}
