import { fbm2, hash2, valueNoise2 } from "./noise";
import { SEA_LEVEL } from "./worldgen";

/**
 * Relief et tracé de l'eau, à partir de la seed seule : même seed, même carte, quel que soit l'ordre de génération des chunks (et dans les Workers).
 *
 * Une rivière part d'une source en hauteur et descend de nœud en nœud sur une grille de `NODE` blocs, toujours vers le voisin le plus bas : deux
 * rivières qui atteignent le même nœud suivent ensuite le même chemin, donc se rejoignent. Dans une cuvette, l'eau forme un lac à la hauteur de
 * son bord le plus bas, et en ressort par là. Les hauteurs ci-dessous sont des altitudes de surface : un bloc plein en y a son dessus à y + 1.
 */

/** Altitude de la surface de la mer. */
export const SEA_SURFACE = SEA_LEVEL + 1;
/** Plafond du relief : plus haut bloc de sol possible. */
export const LAND_TOP = 120;
/** Maille du tracé, en blocs. */
const NODE = 8;
/** Une source possible par carré de ce côté, en nœuds. */
const SPRING_CELL = 20;
/** Longueur maximale d'une rivière, en nœuds : au-delà, elle s'arrête au dernier lac traversé. */
const MAX_NODES = 72;
/** Portée d'une rivière depuis sa source, en nœuds (les détours des lacs compris). */
const REACH = 96;
/** Un lac ne dépasse ni cette surface (en nœuds), ni cette profondeur. */
const LAKE_NODES = 260;
const LAKE_DEPTH = 9;
/** Une rivière ne se termine pas dans une cuvette plus petite que ça (en nœuds). */
const END_NODES = 6;
/** L'eau coule un peu sous le niveau du sol. */
const SUNK = 0.3;
/** Demi-largeur d'un ruisseau et d'une rivière, en blocs : elle grandit avec la distance à la source. */
const THIN = 0.95;
const WIDE = 2.7;
/** Berge plate au ras de l'eau, en blocs : en plaine, et ce que la montagne y ajoute. */
const SHELF = 2;
const SHELF_MOUNTAIN = 2;
/** Au-delà de la berge, largeur de la pente qui rejoint le relief : en plaine, et ce que la montagne y ajoute. */
const SLOPE = 9;
const SLOPE_MOUNTAIN = 3;
/** Plus grande distance à l'eau où une rivière change le relief. */
const VALLEY = SHELF + SHELF_MOUNTAIN + SLOPE + SLOPE_MOUNTAIN;
/** Côté des tuiles qui indexent les rivières, en blocs. */
const TILE = 64;
/** Plus grande distance à laquelle une rivière ou un lac change le relief : la vallée, la demi-largeur et le décalage des méandres (5 au plus). */
const MARGIN = Math.ceil(VALLEY + WIDE + 5);

const clamp01 = (t: number): number => (t < 0 ? 0 : t > 1 ? 1 : t);
const smooth = (t: number): number => {
  const c = clamp01(t);
  return c * c * (3 - 2 * c);
};

interface Point {
  x: number;
  z: number;
  /** Altitude de la surface de l'eau. */
  s: number;
  /** Demi-largeur. */
  w: number;
}

interface Lake {
  id: string;
  surface: number;
  /** Nœuds sous l'eau. */
  nodes: Set<string>;
  x0: number;
  x1: number;
  z0: number;
  z1: number;
}

interface River {
  points: Point[];
  lakes: Lake[];
}

/** Bassin d'une cuvette : le lac, puis le chemin de son fond jusqu'au premier nœud au-delà du bord (vide si l'eau n'en ressort pas). */
interface Basin {
  lake: Lake;
  exit: [number, number][];
}

interface Tile {
  segments: [Point, Point][];
  lakes: Lake[];
}

/** Ce que l'hydrographie dit d'une colonne. */
export interface Column {
  /** Altitude du sol. */
  ground: number;
  /** Altitude de la surface de l'eau (nombre entier de blocs), ou null. Le sol est alors le fond du lit. */
  water: number | null;
  /** 0 : plaine ; 1 : pleine montagne. */
  mountain: number;
  marsh: boolean;
}

export class Hydrology {
  private nodeHeights = new Map<string, number>();
  private basins = new Map<string, Basin>();
  private rivers = new Map<string, River | null>();
  private tiles = new Map<string, Tile>();

  constructor(private seed: number) {}

  private mountainAt(x: number, z: number): number {
    return smooth((fbm2(this.seed + 5003, x / 380, z / 380, 2) - 0.5) / 0.2);
  }

  /** Grandes formes du relief (altitude du sol, sans détail). */
  private base(bx: number, bz: number, mountain = this.mountainAt(bx, bz)): number {
    // Décalage lent des coordonnées : les côtes et les lacs perdent leurs bords alignés sur la grille du bruit.
    const x = bx + (valueNoise2(this.seed + 101, bx / 70, bz / 70) - 0.5) * 60;
    const z = bz + (valueNoise2(this.seed + 103, bx / 70, bz / 70) - 0.5) * 60;
    const land = fbm2(this.seed, x / 240, z / 240, 3);
    let h = SEA_SURFACE + 6 + (land - 0.45) * 70;
    if (h > 34) h = 34 + (h - 34) * 0.55; // plaines et collines douces au-dessus des côtes
    if (mountain > 0) {
      const ridge = 1 - Math.abs(2 * fbm2(this.seed + 9001, x / 170, z / 170, 3) - 1);
      h += mountain * (8 + 72 * Math.pow(clamp01(ridge * 1.25 - 0.25), 1.6));
    }
    return Math.max(6, Math.min(LAND_TOP - 6, h));
  }

  /** Position d'un nœud, décalée au hasard : les rivières ne suivent pas une grille. */
  private nodeAt(i: number, k: number): [number, number] {
    return [(i + 0.5 + (hash2(this.seed + 31, i, k) - 0.5) * 0.6) * NODE, (k + 0.5 + (hash2(this.seed + 37, i, k) - 0.5) * 0.6) * NODE];
  }

  private height(i: number, k: number): number {
    const key = `${i},${k}`;
    let h = this.nodeHeights.get(key);
    if (h === undefined) {
      const [x, z] = this.nodeAt(i, k);
      h = this.base(x, z);
      if (this.nodeHeights.size > 200_000) this.nodeHeights.clear();
      this.nodeHeights.set(key, h);
    }
    return h;
  }

  /** Voisin le plus bas, ou null au fond d'une cuvette. */
  private next(i: number, k: number): [number, number] | null {
    let best = this.height(i, k);
    let to: [number, number] | null = null;
    for (let dk = -1; dk <= 1; dk++) for (let di = -1; di <= 1; di++) {
      const h = this.height(i + di, k + dk);
      if (h < best) {
        best = h;
        to = [i + di, k + dk];
      }
    }
    return to;
  }

  /** Remplit la cuvette dont le fond est (i, k), jusqu'au bord le plus bas. Ne dépend que de la cuvette : toutes les rivières y trouvent le même lac. */
  private basin(i: number, k: number): Basin {
    const id = `${i},${k}`;
    const known = this.basins.get(id);
    if (known) return known;
    const from = new Map<string, string | null>([[id, null]]);
    const edge: { i: number; k: number; h: number }[] = [{ i, k, h: this.height(i, k) }];
    const inside: { i: number; k: number; h: number }[] = [];
    const floor = edge[0]!.h;
    let level = floor;
    let out: { i: number; k: number } | null = null;
    while (edge.length > 0) {
      let low = 0;
      for (let n = 1; n < edge.length; n++) if (edge[n]!.h < edge[low]!.h) low = n;
      const c = edge.splice(low, 1)[0]!;
      if (c.h < level) {
        out = c; // plus bas que le bord franchi : l'eau s'échappe par ici
        break;
      }
      if (inside.length >= LAKE_NODES || c.h > floor + LAKE_DEPTH) break;
      level = c.h;
      inside.push(c);
      for (let dk = -1; dk <= 1; dk++) for (let di = -1; di <= 1; di++) {
        const key = `${c.i + di},${c.k + dk}`;
        if (from.has(key)) continue;
        from.set(key, `${c.i},${c.k}`);
        edge.push({ i: c.i + di, k: c.k + dk, h: this.height(c.i + di, c.k + dk) });
      }
    }
    const surface = Math.max(SEA_SURFACE, Math.floor(level));
    const lake: Lake = { id, surface, nodes: new Set(), x0: Infinity, x1: -Infinity, z0: Infinity, z1: -Infinity };
    for (const c of inside) {
      if (c.h >= surface && !(c.i === i && c.k === k)) continue;
      lake.nodes.add(`${c.i},${c.k}`);
      lake.x0 = Math.min(lake.x0, (c.i - 1) * NODE);
      lake.x1 = Math.max(lake.x1, (c.i + 2) * NODE);
      lake.z0 = Math.min(lake.z0, (c.k - 1) * NODE);
      lake.z1 = Math.max(lake.z1, (c.k + 2) * NODE);
    }
    const exit: [number, number][] = [];
    for (let at: string | null | undefined = out && `${out.i},${out.k}`; at; at = from.get(at)) exit.unshift(at.split(",").map(Number) as [number, number]);
    const basin = { lake, exit };
    if (this.basins.size > 4096) this.basins.clear();
    this.basins.set(id, basin);
    return basin;
  }

  /** Rivière qui naît dans le carré (a, b), ou null. */
  private river(a: number, b: number): River | null {
    const key = `${a},${b}`;
    let r = this.rivers.get(key);
    if (r === undefined) {
      r = this.trace(a, b);
      if (this.rivers.size > 4096) this.rivers.clear();
      this.rivers.set(key, r);
    }
    return r;
  }

  private trace(a: number, b: number): River | null {
    const i0 = Math.floor((a + 0.15 + 0.7 * hash2(this.seed + 41, a, b)) * SPRING_CELL);
    const k0 = Math.floor((b + 0.15 + 0.7 * hash2(this.seed + 43, a, b)) * SPRING_CELL);
    const top = this.height(i0, k0);
    // Une source en montagne presque toujours, en colline parfois, jamais au bord de la mer.
    if (top < SEA_SURFACE + 5 || hash2(this.seed + 47, a, b) > (top > 48 ? 0.95 : 0.55)) return null;
    const path: { i: number; k: number; lake: number | null }[] = [{ i: i0, k: k0, lake: null }];
    const lakes: Lake[] = [];
    let end = -1; // dernier nœud où la rivière peut s'arrêter : un lac ou la mer
    while (path.length < MAX_NODES) {
      const { i, k } = path[path.length - 1]!;
      if (this.height(i, k) <= SEA_SURFACE - 4) {
        end = path.length;
        break;
      }
      const to = this.next(i, k);
      if (to) {
        path.push({ i: to[0], k: to[1], lake: null });
        continue;
      }
      const { lake, exit } = this.basin(i, k);
      lakes.push(lake);
      path[path.length - 1]!.lake = lake.surface;
      if (lake.nodes.size >= END_NODES) end = path.length;
      if (exit.length === 0) break;
      const last = exit[exit.length - 1]!;
      for (const n of exit.slice(1, -1)) path.push({ i: n[0], k: n[1], lake: lake.surface });
      path.push({ i: last[0], k: last[1], lake: null });
      if (Math.max(Math.abs(last[0] - i0), Math.abs(last[1] - k0)) > REACH - 24) break;
    }
    if (end < 3) return null;
    const nodes = path.slice(0, end);
    // Altitude de l'eau : elle suit le sol, sans jamais remonter vers l'aval.
    const s = nodes.map((n) => Math.max(SEA_SURFACE, n.lake ?? this.height(n.i, n.k) - SUNK));
    for (let n = 1; n < s.length; n++) if (nodes[n]!.lake === null) s[n] = Math.min(s[n]!, s[n - 1]!);
    for (let n = s.length - 2; n >= 0; n--) s[n] = Math.max(s[n]!, s[n + 1]!);
    const points = nodes.map((n, d): Point => {
      const [x, z] = this.nodeAt(n.i, n.k);
      return { x, z, s: s[d]!, w: THIN + (WIDE - THIN) * smooth(d / 38) };
    });
    return { points, lakes: lakes.filter((l) => l.nodes.size > 0) };
  }

  private tile(tx: number, tz: number): Tile {
    const key = `${tx},${tz}`;
    const known = this.tiles.get(key);
    if (known) return known;
    const x0 = tx * TILE - MARGIN;
    const z0 = tz * TILE - MARGIN;
    const x1 = x0 + TILE + 2 * MARGIN;
    const z1 = z0 + TILE + 2 * MARGIN;
    const tile: Tile = { segments: [], lakes: [] };
    const step = SPRING_CELL * NODE;
    const far = REACH * NODE;
    const had = new Set<string>();
    for (let b = Math.floor((z0 - far) / step); b <= Math.floor((z1 + far) / step); b++) {
      for (let a = Math.floor((x0 - far) / step); a <= Math.floor((x1 + far) / step); a++) {
        const river = this.river(a, b);
        if (!river) continue;
        for (let n = 1; n < river.points.length; n++) {
          const p = river.points[n - 1]!;
          const q = river.points[n]!;
          if (Math.max(p.x, q.x) < x0 || Math.min(p.x, q.x) > x1 || Math.max(p.z, q.z) < z0 || Math.min(p.z, q.z) > z1) continue;
          tile.segments.push([p, q]);
        }
        for (const lake of river.lakes) {
          if (had.has(lake.id) || lake.x1 < x0 || lake.x0 > x1 || lake.z1 < z0 || lake.z0 > z1) continue;
          had.add(lake.id);
          tile.lakes.push(lake);
        }
      }
    }
    if (this.tiles.size > 256) this.tiles.delete(this.tiles.keys().next().value!);
    this.tiles.set(key, tile);
    return tile;
  }

  /** Distance de la colonne au nœud du lac le plus proche ; Infinity au-delà d'une maille et demie. */
  private toLake(lake: Lake, x: number, z: number): number {
    if (x < lake.x0 || x > lake.x1 || z < lake.z0 || z > lake.z1) return Infinity;
    let near = Infinity;
    const i = Math.floor(x / NODE);
    const k = Math.floor(z / NODE);
    for (let dk = -1; dk <= 1; dk++) for (let di = -1; di <= 1; di++) {
      if (lake.nodes.has(`${i + di},${k + dk}`)) near = Math.min(near, Math.hypot((i + di + 0.5) * NODE - x, (k + dk + 0.5) * NODE - z));
    }
    return near;
  }

  /** Relief et eau d'une colonne, sans tenir compte de ses voisines (voir `createLandscape` pour les berges). */
  column(x: number, z: number): Column {
    const mountain = this.mountainAt(x, z);
    const base = this.base(x, z, mountain);
    const detail = (fbm2(this.seed + 7001, x / 34, z / 34, 3) - 0.5) * (5 + 16 * mountain);
    let ground = base + detail;
    let water: number | null = null;
    let marsh = false;
    // Marais : terres basses et plates, au ras de l'eau, criblées de flaques d'un bloc.
    // Il s'efface peu à peu quand le terrain monte : pas de falaise à sa limite.
    const low = mountain < 0.05 && base > SEA_SURFACE - 1 ? (1 - smooth((base - SEA_SURFACE - 4) / 6)) * (1 - smooth(mountain / 0.05)) : 0;
    const wet = low > 0 ? low * smooth((fbm2(this.seed + 6007, x / 150, z / 150, 2) - 0.5) / 0.1) : 0;
    if (wet > 0) {
      const flat = SEA_SURFACE + 0.2;
      ground += (flat - ground) * wet;
      marsh = wet > 0.15; // ses abords restent en herbe : pas de plage autour d'un marais
      if (wet > 0.98) {
        ground = SEA_SURFACE;
        if (valueNoise2(this.seed + 6011, x / 6, z / 6) * 0.6 + valueNoise2(this.seed + 6013, x / 15, z / 15) * 0.4 > 0.52) {
          ground = SEA_SURFACE - 1;
          water = SEA_SURFACE;
        }
      }
    }

    const tile = this.tile(Math.floor(x / TILE), Math.floor(z / TILE));
    for (const lake of tile.lakes) {
      const away = this.toLake(lake, x, z);
      if (away === Infinity) continue;
      const rise = base - lake.surface;
      if (rise < 0 && (water === null || water <= lake.surface)) {
        water = lake.surface;
        ground = lake.surface - 1.2 + rise * 0.9;
        marsh = false;
      } else if (rise >= 0 && water === null) {
        // Rive plate au niveau du lac tant que le relief ne le dépasse que de peu, puis en pente douce.
        const up = rise - 1 - 2 * mountain;
        ground = lake.surface + (ground - lake.surface) * Math.max(smooth(up / 5), smooth((away - NODE * 0.75) / (NODE * 0.75)));
      }
    }

    // Les méandres : la colonne est décalée par un bruit lent avant de chercher la rivière la plus proche.
    const px = x + 0.5 + (valueNoise2(this.seed + 8009, x / 20, z / 20) - 0.5) * 9;
    const pz = z + 0.5 + (valueNoise2(this.seed + 8011, x / 20, z / 20) - 0.5) * 9;
    let near = Infinity;
    let bank = 0;
    let depth = 0;
    let surface = -Infinity;
    for (const [p, q] of tile.segments) {
      const vx = q.x - p.x;
      const vz = q.z - p.z;
      const t = clamp01(((px - p.x) * vx + (pz - p.z) * vz) / (vx * vx + vz * vz));
      const w = p.w + (q.w - p.w) * t;
      const d = Math.hypot(px - p.x - vx * t, pz - p.z - vz * t) - w;
      if (d >= Math.min(near, VALLEY) && d >= 0) continue;
      const s = p.s + (q.s - p.s) * t;
      if (d < near) {
        near = d;
        bank = s;
      }
      if (d < 0) {
        surface = surface === -Infinity ? s : Math.min(surface, s); // au confluent, le cours le plus bas l'emporte
        depth = Math.max(depth, 1.2 + (0.25 + 0.45 * w) * (1 - ((d + w) / w) ** 2));
      }
    }
    if (near < 0) {
      if (water === null || surface > water) {
        water = Math.round(surface);
        ground = Math.min(ground, water - depth);
        marsh = false;
      } else ground = Math.min(ground, water - depth);
    } else if (near < VALLEY && water === null && (ground >= SEA_SURFACE || bank > SEA_SURFACE + 0.05)) {
      // Le dessus de la berge est au niveau de l'eau, à plat sur quelques blocs ; le relief ne monte (ou ne descend) qu'ensuite.
      const level = Math.round(bank);
      ground = level + (ground - level) * smooth((near - SHELF - SHELF_MOUNTAIN * mountain) / (SLOPE + SLOPE_MOUNTAIN * mountain));
    }
    if (water === null && ground < SEA_SURFACE) water = SEA_SURFACE;
    return { ground: Math.max(4, Math.min(LAND_TOP, ground)), water, mountain, marsh };
  }
}
