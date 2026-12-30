import { AIR, FLUID_LEVELS, type BlockDef } from "../blocks";

/** Fluide calculé en nappe ; la lave et les fluides des mods gardent l'ancien moteur. */
export const WATER = "base:water";

/**
 * Ce qu'est une case pour la nappe : `vide` (l'eau peut y aller), `sol` (tout obstacle) ou `source` (l'eau qui arrive dessus est absorbée).
 */
export type Nature = "vide" | "sol" | "source";

/** L'eau alimentée est lue comme du vide : la forme de la nappe ne dépend que des solides et des sources. */
export function natureOf(id: number, def: BlockDef): Nature {
  if (id === AIR) return "vide";
  if (def.fluid?.fluid !== WATER) return "sol";
  return def.fluid.source ? "source" : "vide";
}

/** Eau alimentée : celle que la nappe écrit, et retire quand plus aucune source ne l'atteint. */
export const isFed = (def: BlockDef): boolean => def.fluid?.fluid === WATER && !def.fluid.source;

/** Eau alimentée qui remplit sa case. */
export const isFullDef = (def: BlockDef): boolean => isFed(def) && def.fluid!.level === FLUID_LEVELS;
