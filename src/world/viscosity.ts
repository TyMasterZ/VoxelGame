import { FLUID_LEVELS } from "./blocks";
import { FRONT_TICKS, GAIN_MAX } from "./current";

/**
 * Réglages d'écoulement d'un fluide, tous tirés de sa seule viscosité (1 à 20). L'eau (1) garde ses constantes telles quelles ;
 * les autres en sont déduites avec `c`, sa racine cubique (lave : 8, donc c = 2). Les débits valent « par action », les délais sont en pas.
 */
export interface FlowProfile {
  /** La case agit un pas sur `every`. */
  every: number;
  /** Ce qu'une source verse vers le bas. */
  sourceFall: number;
  /** Débit maximal d'une chute, et de son front quand il franchit un bloc. */
  fallMax: number;
  frontMax: number;
  /** Épaisseur que garde chaque case d'une chute tant que l'amont l'alimente : un fluide lent tombe en colonne, pas en gouttes invisibles. */
  column: number;
  /** Pas avant que le front d'une chute franchisse le bloc suivant. */
  fallDelay: number;
  /** Pas avant que le bord d'une eau alimentée mouille une case sèche. */
  frontDelay: number;
  /** Conductance et passes d'étalement : eau alimentée, puis eau finie. */
  k: number;
  passes: number;
  finiteK: number;
  finitePasses: number;
  /** Différence de charge par case à laquelle le fluide alimenté se met au repos sur le sol. */
  slope: number;
  /** Ce qu'il faut en plus de la pente pour entrer dans une case sèche. */
  entry: number;
  /** Part de la pente sous laquelle le fluide fini s'arrête. */
  finiteSlack: number;
  /** Profondeur sous laquelle le fluide fini n'avance plus. */
  cover: number;
  /** Portée horizontale (en cases) du fluide alimenté, depuis la source ou le pied de la dernière chute. */
  range: number;
  /** Ce qu'une case reçoit au plus par passe d'étalement. */
  gain: number;
  /** Ce qu'une source envoie vers un trou voisin, et la part de son volume qu'une autre case y envoie. */
  sourceHole: number;
  hole: number;
  /** Volume gardé au bout de la portée. */
  limit: number;
  /** Une case qui vient d'être atteinte se remplit doucement. */
  young: boolean;
  /** Il forme des cours d'eau, avec écume. */
  streams: boolean;
}

const EPS = 2 / FLUID_LEVELS;
/** Portée de l'eau. */
export const FED_REACH = 10;

const WATER: FlowProfile = {
  every: 1,
  sourceFall: 1 / FLUID_LEVELS,
  fallMax: 6 / FLUID_LEVELS,
  frontMax: 4 / FLUID_LEVELS,
  column: 0,
  fallDelay: 5,
  frontDelay: FRONT_TICKS,
  k: 0.3,
  passes: 8,
  finiteK: 0.2,
  finitePasses: 3,
  slope: EPS,
  entry: 1 / FLUID_LEVELS,
  finiteSlack: 0,
  cover: 1 / 9,
  range: FED_REACH,
  gain: 1,
  sourceHole: 0.5,
  hole: 1,
  limit: EPS,
  young: true,
  streams: true,
};

/** Freinage de l'étalement : la conductance baisse comme `c` à cette puissance (lave : 8 fois moins que l'eau). */
const DRAG = 3;

const profiles = new Map<number, FlowProfile>([[1, WATER]]);

function derive(viscosity: number): FlowProfile {
  const c = Math.cbrt(viscosity);
  const every = viscosity < 4 ? 1 : viscosity < 8 ? 2 : 4;
  const fed = (2.4 * every) / c ** DRAG;
  const finite = Math.min(0.6, 2.4 / c ** DRAG) * every;
  const passes = Math.ceil(fed / WATER.k);
  const finitePasses = Math.ceil(finite / WATER.finiteK);
  // Lave : 2,5 niveaux par case, la plus forte pente qui laisse une source posée au sol atteindre sa portée de 5 cases.
  const slope = EPS * Math.cbrt(c);
  return {
    every,
    sourceFall: (WATER.sourceFall * every) / c ** 2,
    fallMax: (WATER.fallMax * every) / viscosity,
    frontMax: (WATER.frontMax * every) / viscosity,
    column: (1.5 * c) / FLUID_LEVELS,
    fallDelay: Math.round(WATER.fallDelay * c ** 2),
    frontDelay: WATER.frontDelay * viscosity,
    k: fed / passes,
    passes,
    finiteK: finite / finitePasses,
    finitePasses,
    slope,
    entry: c / FLUID_LEVELS,
    finiteSlack: 1 - 1 / c,
    cover: Math.max(WATER.cover, (1.5 * c) / FLUID_LEVELS),
    range: Math.round(WATER.range / c),
    gain: (GAIN_MAX * every) / c ** 2 / passes,
    sourceHole: (WATER.sourceHole * every) / c ** DRAG,
    hole: 1 / c,
    limit: slope + c / FLUID_LEVELS,
    young: false,
    streams: false,
  };
}

export function flowOf(viscosity: number): FlowProfile {
  let profile = profiles.get(viscosity);
  if (!profile) profiles.set(viscosity, (profile = derive(viscosity)));
  return profile;
}
