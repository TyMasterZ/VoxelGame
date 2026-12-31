import { AIR, FLUID_LEVELS, type BlockDef } from "../blocks";

/** Fluide de nappe par défaut ; la lave en est un autre, les fluides des mods gardent l'ancien moteur. */
export const WATER = "base:water";

/**
 * Ce qu'est une case pour la nappe : `vide` (l'eau peut y aller), `sol` (tout obstacle) ou `source` (l'eau qui arrive dessus est absorbée).
 */
export type Nature = "vide" | "sol" | "source";

/** L'eau alimentée est lue comme du vide : la forme de la nappe ne dépend que des solides et des sources. */
export function natureOf(id: number, def: BlockDef, fluid = WATER): Nature {
  if (id === AIR) return "vide";
  if (def.fluid?.fluid !== fluid) return "sol";
  return def.fluid.source ? "source" : "vide";
}

/** Eau alimentée : celle que la nappe écrit, et retire quand plus aucune source ne l'atteint. */
export const isFed = (def: BlockDef, fluid = WATER): boolean => def.fluid?.fluid === fluid && !def.fluid.source;

/** Eau alimentée qui remplit sa case. */
export const isFullDef = (def: BlockDef, fluid = WATER): boolean => isFed(def, fluid) && def.fluid!.level === FLUID_LEVELS;
