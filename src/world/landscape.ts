import type { BlockRegistry } from "./blocks";
import { CHUNK_SIZE, WORLD_MIN_Y, type Chunk } from "./chunk";
import { hash2 } from "./noise";
import { type Column, Hydrology, LAND_TOP, SEA_SURFACE } from "./rivers";
import { type OreRule, pickOre } from "./worldgen";

/** Côté de la fenêtre calculée pour un chunk : lui-même et une colonne de chaque côté, pour connaître les voisines. */
const WIDE = CHUNK_SIZE + 2;
/** Altitudes à partir desquelles la roche, puis la neige, remplacent l'herbe. */
const ROCK_LINE = 74;
const SNOW_LINE = 96;

/** Colonne prête à être posée. */
interface Built {
  /** Dernier bloc de sol. */
  top: number;
  /** Altitude de la surface de l'eau (dessus du dernier bloc d'eau), ou null. */
  water: number | null;
  /** Première case d'eau ouverte sur le côté (l'eau voisine est plus basse) ; au-dessus de la surface s'il n'y en a pas. */
  open: number;
  surface: number;
  under: number;
}

const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
const DIAGONALS = [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const;
/** Dernière case d'eau d'une surface d'altitude `s`. */
const topCell = (s: number): number => s - 1;

export interface Landscape {
  generate: (chunk: Chunk) => void;
  /** Sources d'une colonne de chunks ouvertes sur le côté : d'elles part la pente des dénivelés (voir `World.openSources`). */
  openSources: (cx: number, cz: number) => [number, number, number][];
}

/**
 * Paysages : montagnes, vallées, rivières, lacs, marais et mer. L'eau générée n'est faite que de sources pleines, au repos sans aucun calcul.
 * Une rivière descend par marches : la source du haut est ouverte sur la case au-dessus de l'eau du bas, où la physique dessine la pente à
 * l'approche d'un joueur. Aucune eau n'est suspendue : la berge monte toujours au moins aussi haut que l'eau qu'elle retient,
 * son dessus au niveau de la surface là où le relief le permet.
 */
export function createLandscape(seed: number, registry: BlockRegistry, ores: readonly OreRule[] = []): Landscape {
  const grass = registry.require("base:grass");
  const dirt = registry.require("base:dirt");
  const stone = registry.require("base:stone");
  const sand = registry.require("base:sand");
  const snow = registry.require("base:snow");
  const water = registry.fluidBlock("base:water", "source");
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
      let lowest = Infinity;
      for (const [dx, dz] of DIRS) {
        const beside = raw[(lz + 1 + dz) * WIDE + lx + 1 + dx]!.water;
        highest = Math.max(highest, beside ?? -Infinity);
        lowest = Math.min(lowest, beside ?? Infinity);
      }
      // La berge retient aussi l'eau en diagonale : au pied d'une marche, la pente du haut ne s'y répand pas.
      for (const [dx, dz] of DIAGONALS) highest = Math.max(highest, raw[(lz + 1 + dz) * WIDE + lx + 1 + dx]!.water ?? -Infinity);
      let top = Math.round(c.ground) - 1;
      if (c.water !== null) top = Math.min(Math.floor(c.ground) - 1, topCell(c.water) - 1); // toujours au moins une case d'eau
      else top = Math.max(top, topCell(highest)); // berge
      const open = Math.max(top, topCell(lowest)) + 1;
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
      out.push({ top, water: c.water, open, surface, under });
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

  const openSources = (cx: number, cz: number): [number, number, number][] => {
    const out: [number, number, number][] = [];
    columnsOf(cx, cz).forEach((c, i) => {
      if (c.water === null) return;
      for (let y = c.open; y <= topCell(c.water); y++) out.push([cx * CHUNK_SIZE + (i % CHUNK_SIZE), y, cz * CHUNK_SIZE + Math.floor(i / CHUNK_SIZE)]);
    });
    return out;
  };

  const generate = (chunk: Chunk): void => {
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
      for (let y = Math.max(c.top + 1, baseY); y <= Math.min(topCell(c.water), last); y++) chunk.set(lx, y - baseY, lz, water);
    }
  };
  return { generate, openSources };
}
