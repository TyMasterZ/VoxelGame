import { type BlockRegistry, FLUID_LEVELS } from "./blocks";
import { CHUNK_SIZE, WORLD_MIN_Y, type Chunk } from "./chunk";
import { hash2 } from "./noise";
import { type Column, Hydrology, LAND_TOP, SEA_SURFACE } from "./rivers";
import { type OreRule, pickOre } from "./worldgen";

/** Côté de la fenêtre calculée pour un chunk : lui-même et une colonne de chaque côté, pour connaître les voisines. */
const WIDE = CHUNK_SIZE + 2;
/** Altitudes à partir desquelles la roche, puis la neige, remplacent l'herbe. */
const ROCK_LINE = 74;
const SNOW_LINE = 96;
/** Niveau d'eau du rideau d'une chute, et de la première case sous le bord. */
const CURTAIN_LEVEL = 8;

/** Colonne prête à être posée. */
interface Built {
  /** Dernier bloc de sol. */
  top: number;
  /** Altitude de la surface de l'eau (dessus du dernier bloc d'eau, en seizièmes de bloc), ou null. */
  water: number | null;
  /** Dernière case du rideau d'eau qui tombe d'une voisine plus haute, ou null. */
  curtain: number | null;
  surface: number;
  under: number;
}

const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
/** Dernière case d'eau d'une surface d'altitude `s`. */
const topCell = (s: number): number => Math.ceil(s) - 1;

/**
 * Paysages : montagnes, vallées, rivières en pente, lacs, marais et mer. L'eau générée est faite de sources (au repos, sans aucun calcul) : pleines
 * dans les lacs, à hauteur réglée dans les rivières, dont la surface descend ainsi en continu. Seul le rideau des chutes est de l'eau ordinaire.
 * Aucune eau n'est suspendue : la berge monte toujours au moins aussi haut que l'eau qu'elle retient.
 */
export function createLandscape(seed: number, registry: BlockRegistry, ores: readonly OreRule[] = []): (chunk: Chunk) => void {
  const grass = registry.require("base:grass");
  const dirt = registry.require("base:dirt");
  const stone = registry.require("base:stone");
  const sand = registry.require("base:sand");
  const snow = registry.require("base:snow");
  const river = Array.from({ length: FLUID_LEVELS }, (_, i) => registry.riverBlock("base:water", i + 1));
  const full = river[FLUID_LEVELS - 1]!;
  const falling = registry.fluidBlock("base:water", CURTAIN_LEVEL);
  const hydrology = new Hydrology(seed);

  const build = (cx: number, cz: number): Built[] => {
    const x0 = cx * CHUNK_SIZE - 1;
    const z0 = cz * CHUNK_SIZE - 1;
    const raw: Column[] = [];
    for (let k = 0; k < WIDE; k++) for (let i = 0; i < WIDE; i++) raw.push(hydrology.column(x0 + i, z0 + k));
    const out: Built[] = [];
    for (let lz = 0; lz < CHUNK_SIZE; lz++) for (let lx = 0; lx < CHUNK_SIZE; lx++) {
      const c = raw[(lz + 1) * WIDE + lx + 1]!;
      let highest = -Infinity;
      for (const [dx, dz] of DIRS) highest = Math.max(highest, raw[(lz + 1 + dz) * WIDE + lx + 1 + dx]!.water ?? -Infinity);
      let top = Math.round(c.ground) - 1;
      let curtain: number | null = null;
      if (c.water !== null) {
        top = Math.min(Math.floor(c.ground) - 1, topCell(c.water) - 1); // toujours au moins une case d'eau
        if (topCell(highest) - topCell(c.water) >= 2) curtain = topCell(highest);
      } else top = Math.max(top, topCell(highest)); // berge
      const x = x0 + 1 + lx;
      const z = z0 + 1 + lz;
      const rough = (hash2(seed + 71, x, z) - 0.5) * 6; // les limites de la roche et de la neige sont irrégulières
      let surface = grass;
      let under = dirt;
      if (c.water !== null) surface = under = c.marsh ? dirt : sand;
      else if (top + 1 <= SEA_SURFACE + 1 && !c.marsh) surface = under = sand;
      else if (top + rough > SNOW_LINE) {
        surface = snow;
        under = stone;
      } else if (top + rough > ROCK_LINE) surface = under = stone;
      out.push({ top, water: c.water, curtain, surface, under });
    }
    return out;
  };

  // Les chunks empilés d'une colonne partagent leur relief : on le garde un moment.
  const columns = new Map<string, Built[]>();
  const columnsOf = (cx: number, cz: number): Built[] => {
    const key = `${cx},${cz}`;
    let c = columns.get(key);
    if (!c) {
      c = build(cx, cz);
      if (columns.size >= 512) columns.delete(columns.keys().next().value!);
      columns.set(key, c);
    }
    return c;
  };

  return (chunk) => {
    const baseY = chunk.cy * CHUNK_SIZE;
    const last = baseY + CHUNK_SIZE - 1;
    if (last < WORLD_MIN_Y || baseY > LAND_TOP) return;
    const built = columnsOf(chunk.cx, chunk.cz);
    for (let lz = 0; lz < CHUNK_SIZE; lz++) for (let lx = 0; lx < CHUNK_SIZE; lx++) {
      const c = built[lz * CHUNK_SIZE + lx]!;
      const wx = chunk.cx * CHUNK_SIZE + lx;
      const wz = chunk.cz * CHUNK_SIZE + lz;
      for (let y = Math.max(baseY, WORLD_MIN_Y); y <= Math.min(c.top, last); y++) {
        const id = y === c.top ? c.surface : y >= c.top - 3 ? c.under : ores.length > 0 ? pickOre(seed, ores, wx, y, wz, stone) : stone;
        chunk.set(lx, y - baseY, lz, id);
      }
      if (c.water === null) continue;
      const cell = topCell(c.water);
      for (let y = Math.max(c.top + 1, baseY); y <= Math.min(cell, last); y++) chunk.set(lx, y - baseY, lz, y < cell ? full : river[Math.round((c.water - cell) * FLUID_LEVELS) - 1]!);
      if (c.curtain !== null) for (let y = Math.max(cell + 1, baseY); y <= Math.min(c.curtain, last); y++) chunk.set(lx, y - baseY, lz, falling);
    }
  };
}
