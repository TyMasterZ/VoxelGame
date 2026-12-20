import { FLUID_LEVELS } from "./blocks";
import { CHUNK_SIZE, WORLD_MIN_Y } from "./chunk";
import { nearest } from "./topology";
import type { World } from "./world";

/** Coordonnées horizontales dans [-2^18, 2^18[ (monde ≤ 10 000 chunks de 16 blocs) : clé numérique d'une cellule. */
const B = 1 << 19;
const BIAS = 1 << 18;
const keyOf = (x: number, y: number, z: number): number => ((y - WORLD_MIN_Y) * B + z + BIAS) * B + x + BIAS;
const decode = (key: number): [number, number, number] => {
  const rest = Math.floor(key / B);
  return [(key % B) - BIAS, Math.floor(rest / B) + WORLD_MIN_Y, (rest % B) - BIAS];
};

/** Cellule vue par la simulation : vide, fluide (nom + quantité) ou obstacle. */
interface Cell {
  kind: "empty" | "fluid" | "blocked";
  fluid: string;
  amount: number;
  /** Source naturelle : inépuisable, jamais écrasée. */
  source: boolean;
}

/** Position d'un joueur (x, y, z) : la simulation n'avance qu'autour d'eux. */
export type Viewer = readonly [number, number, number];

/** Rayon d'activité autour d'un joueur, en blocs. */
export const FLUID_RANGE = 96;
/** Pas entre deux mises à jour des cellules dormantes et des chunks réveillés. */
const REFRESH_EVERY = 10;

export interface FluidChange {
  x: number;
  y: number;
  z: number;
  id: number;
}

/** Distance maximale (en cases) à laquelle une cellule bloquée cherche un trou. */
const DROP_RADIUS = 8;
/** Quantité (sur 16) qu'une cellule déverse au plus vers le bas à chaque pas : un huitième toutes les 2 pas (0,1 s), une cellule se remplit en 16 pas (0,8 s). */
const FALL_RATE = 1;
const HORIZONTAL: readonly (readonly [number, number])[] = [
  [0, -1],
  [1, 0],
  [0, 1],
  [-1, 0],
];

/**
 * Simulation de fluides à volume conservé (automate cellulaire déterministe, pas fixe) :
 * chaque cellule contient 0..8 unités d'un seul fluide ; elle tombe d'abord dans la cellule du dessous, puis
 * s'égalise avec ses voisins horizontaux (écart ≥ 2). Seule la réaction lave/eau détruit du volume.
 * Le monde reste la source de vérité : on lit et écrit via getBlock/setBlock (murs, tore et journal inclus).
 */
export class FluidSim {
  private active = new Set<number>();
  /** Cellules actives mais trop loin de tout joueur : en attente de leur approche. */
  private dormant = new Set<number>();
  /** Chunks modifiés dont les fluides ont déjà été réveillés (et qui sont encore proches). */
  private awake = new Set<string>();
  private changes = new Map<number, number>();
  private applying = false;
  private tickCount = 0;

  constructor(private world: World) {
    world.addChangeListener((x, y, z) => {
      if (!this.applying) this.activateAround(x, y, z);
    });
  }

  /** Nombre de cellules en attente d'un traitement. */
  get activeCount(): number {
    return this.active.size;
  }

  /** Active la cellule et ses 6 voisines (le fluide peut devoir bouger). */
  activateAround(x: number, y: number, z: number): void {
    this.activate(x, y, z);
    this.activate(x, y + 1, z);
    this.activate(x, y - 1, z);
    for (const [dx, dz] of HORIZONTAL) this.activate(x + dx, y, z + dz);
  }

  activate(x: number, y: number, z: number): void {
    if (!this.world.contains(y)) return;
    const c = this.world.canon(x, z);
    if (c) this.active.add(keyOf(c.x, y, c.z));
  }

  /** Modifications faites par la simulation depuis le dernier appel (dernier état de chaque cellule), à diffuser. */
  drainChanges(): FluidChange[] {
    const out: FluidChange[] = [];
    for (const [key, id] of this.changes) {
      const [x, y, z] = decode(key);
      out.push({ x, y, z, id });
    }
    this.changes.clear();
    return out;
  }

  /** Cellules dormantes (loin des joueurs). */
  get dormantCount(): number {
    return this.dormant.size;
  }

  private isNear(x: number, y: number, z: number, viewers: readonly Viewer[]): boolean {
    const period = this.world.topology?.period ?? 0;
    for (const v of viewers) {
      if (Math.abs(y - v[1]) <= FLUID_RANGE && Math.abs(nearest(x - v[0], period)) <= FLUID_RANGE && Math.abs(nearest(z - v[2], period)) <= FLUID_RANGE) return true;
    }
    return false;
  }

  /** Réveille les cellules dormantes qui sont devenues proches et les fluides des chunks modifiés entrés dans la zone. */
  private refresh(viewers: readonly Viewer[]): void {
    for (const key of [...this.dormant]) {
      const [x, y, z] = decode(key);
      if (this.isNear(x, y, z, viewers)) {
        this.dormant.delete(key);
        this.active.add(key);
      }
    }
    const world = this.world;
    for (const key of world.editedChunkKeys()) {
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      const near = this.isNear(cx * CHUNK_SIZE + CHUNK_SIZE / 2, cy * CHUNK_SIZE + CHUNK_SIZE / 2, cz * CHUNK_SIZE + CHUNK_SIZE / 2, viewers);
      if (!near) {
        this.awake.delete(key);
        continue;
      }
      if (this.awake.has(key)) continue;
      this.awake.add(key);
      for (const [index, id] of world.chunkEdits(key)) {
        if (!world.registry.get(id).fluid) continue;
        this.activateAround(cx * CHUNK_SIZE + (index % CHUNK_SIZE), cy * CHUNK_SIZE + Math.floor(index / (CHUNK_SIZE * CHUNK_SIZE)), cz * CHUNK_SIZE + (Math.floor(index / CHUNK_SIZE) % CHUNK_SIZE));
      }
    }
  }

  /**
   * Un pas : traite au plus `maxCells` cellules actives (les plus basses d'abord) ; renvoie le nombre traité.
   * Avec `viewers`, seules les cellules proches d'un joueur avancent ; les autres dorment jusqu'à son approche.
   * Chaque pas a deux phases : chute verticale (cellule par cellule, de bas en haut), puis étalement horizontal
   * calculé sur un instantané pour que tous les voisins reçoivent en même temps (pas de direction privilégiée).
   */
  step(maxCells = 2048, viewers?: readonly Viewer[]): number {
    this.tickCount++;
    let keys = [...this.active];
    if (viewers) {
      if (this.tickCount % REFRESH_EVERY === 1) this.refresh(viewers);
      keys = [...this.active].filter((key) => {
        const [x, y, z] = decode(key);
        if (this.isNear(x, y, z, viewers)) return true;
        this.dormant.add(key);
        return false;
      });
    }
    keys.sort((a, b) => a - b);
    this.active = new Set(keys.slice(maxCells));
    const batch = keys.length > maxCells ? keys.slice(0, maxCells) : keys;
    this.applying = true;
    try {
      for (const key of batch) {
        const [x, y, z] = decode(key);
        this.fall(x, y, z, key);
      }
      this.spread(batch);
    } finally {
      this.applying = false;
    }
    return batch.length;
  }

  private read(x: number, y: number, z: number): Cell {
    const world = this.world;
    if (!world.contains(y)) return { kind: "blocked", fluid: "", amount: 0, source: false };
    const c = world.canon(x, z);
    if (!c) return { kind: "blocked", fluid: "", amount: 0, source: false };
    const id = world.getBlock(c.x, y, c.z);
    if (id === 0) return { kind: "empty", fluid: "", amount: 0, source: false };
    const fluid = world.registry.get(id).fluid;
    if (fluid) return { kind: "fluid", fluid: fluid.fluid, amount: fluid.level, source: fluid.source === true };
    return { kind: "blocked", fluid: "", amount: 0, source: false };
  }

  private write(x: number, y: number, z: number, fluid: string, amount: number): void {
    const c = this.world.canon(x, z)!;
    const id = amount <= 0 ? 0 : this.world.registry.fluidBlock(fluid, amount);
    if (this.world.setBlock(c.x, y, c.z, id)) {
      this.changes.set(keyOf(c.x, y, c.z), id);
      this.activateAround(c.x, y, c.z);
    }
  }

  /** Vrai si la cellule peut recevoir ce fluide (vide, ou même fluide pas encore plein ; jamais une source). */
  private accepts(cell: Cell, fluid: string): boolean {
    return cell.kind === "empty" || (cell.kind === "fluid" && cell.fluid === fluid && !cell.source && cell.amount < FLUID_LEVELS);
  }

  /** Phase verticale : réaction lave/eau, puis chute dans la cellule du dessous. */
  private fall(x: number, y: number, z: number, key: number): void {
    const here = this.read(x, y, z);
    if (here.kind !== "fluid") return;
    const fluid = here.fluid;
    const def = this.world.registry.fluidDef(fluid)!;
    if (def.viscosity > 1 && this.tickCount % def.viscosity !== 0) {
      this.active.add(key); // trop visqueux pour ce pas : on y revient
      return;
    }
    if (this.react(x, y, z, here, def.hot)) return;
    const below = this.read(x, y - 1, z);
    if (!this.accepts(below, fluid)) return;
    // Une chute remplit la cellule du dessous à vitesse limitée, et une cellule alimentée par le haut attend d'être pleine
    // avant de laisser passer : la colonne se remplit cellule après cellule, de haut en bas.
    const fed = this.read(x, y + 1, z).kind === "fluid";
    if (fed && !here.source && here.amount < FLUID_LEVELS) return;
    const moved = Math.min(here.amount, FLUID_LEVELS - below.amount, FALL_RATE);
    this.write(x, y - 1, z, fluid, below.amount + moved);
    // Une source n'est jamais décrémentée : ce qui en sort est créé.
    if (!here.source) this.write(x, y, z, fluid, here.amount - moved);
  }

  /** Phase horizontale : flux simultanés vers les 4 voisins (instantané), appliqués dans un ordre fixe avec bornage. */
  private spread(batch: readonly number[]): void {
    interface Transfer {
      from: number;
      to: number;
      fx: number;
      fz: number;
      tx: number;
      tz: number;
      y: number;
      flow: number;
    }
    const transfers: Transfer[] = [];
    for (const key of batch) {
      const [x, y, z] = decode(key);
      const here = this.read(x, y, z);
      if (here.kind !== "fluid") continue;
      const def = this.world.registry.fluidDef(here.fluid)!;
      const hereBelow = this.read(x, y - 1, z);
      if (this.accepts(hereBelow, here.fluid)) continue; // il va tomber : pas d'étalement
      // Posé sur du solide, le fluide peut couler par-dessus un bord ; posé sur du fluide (une colonne qui se remplit), il ne
      // s'écarte que vers des cases elles-mêmes soutenues : la couche du dessous se remplit d'abord, sans éclaboussures.
      const onSolid = hereBelow.kind === "blocked";
      const options: { tx: number; tz: number; diff: number }[] = [];
      const drops: { tx: number; tz: number; diff: number }[] = [];
      let waiting = false;
      // Cellule pleine sous du fluide : la pression de la colonne pousse l'eau vers un voisin pas encore plein, même pour un écart de 1.
      const pressure = here.amount === FLUID_LEVELS && this.read(x, y + 1, z).kind === "fluid";
      for (const [dx, dz] of HORIZONTAL) {
        const side = this.read(x + dx, y, z + dz);
        if (!this.accepts(side, here.fluid)) continue;
        const diff = here.amount - side.amount;
        if (!onSolid && this.accepts(this.read(x + dx, y - 1, z + dz), here.fluid)) {
          waiting = true; // case voisine pas encore soutenue : on attend (et on revient voir au pas suivant)
          continue;
        }
        // Un vide au bord d'un trou : tout ce qui arrive là tombe aussitôt, donc le fluide s'y déverse même sans écart de niveau.
        if (side.kind === "empty" && this.accepts(this.read(x + dx, y - 1, z + dz), here.fluid)) {
          const c = this.world.canon(x + dx, z + dz)!;
          drops.push({ tx: c.x, tz: c.z, diff });
          continue;
        }
        if (diff >= 2 || (pressure && diff >= 1)) {
          const c = this.world.canon(x + dx, z + dz)!;
          options.push({ tx: c.x, tz: c.z, diff });
        }
      }
      if (waiting) this.active.add(key);
      if (options.length === 0 && drops.length === 0) {
        // Pente bloquée (film de 1/16 qui n'avance plus) : s'il existe un trou à proximité, la cellule s'y dirige.
        const dir = here.source || !onSolid ? null : this.towardDrop(x, y, z, here.fluid);
        if (dir) drops.push(dir);
        else continue;
      }
      // L'étalement va deux fois moins vite que la chute (et la viscosité le ralentit encore).
      if (this.tickCount % (def.viscosity * 2) !== 0) {
        this.active.add(key);
        continue;
      }
      if (drops.length > 0) {
        // Priorité à la chute : une cellule se vide vers le trou (une source en envoie sans compter), les autres voisins attendent.
        const per = here.source ? FLUID_LEVELS / 2 : Math.max(1, Math.floor(here.amount / drops.length));
        drops.forEach((o, j) => {
          if (here.source || j < here.amount) transfers.push({ from: key, to: keyOf(o.tx, y, o.tz), fx: x, fz: z, tx: o.tx, tz: o.tz, y, flow: per });
        });
        continue;
      }
      // Diffusion stable : coefficient 1/5 (4 voisins + soi), sans plancher à 1, sinon l'eau oscille d'une case à l'autre sans jamais
      // se poser. Quand tous les écarts sont trop petits pour ce coefficient, une unité passe vers l'unique voisin le plus bas.
      let flows = options.map((o) => (pressure ? 1 : Math.floor(o.diff / 5)));
      if (flows.every((f) => f === 0)) {
        const low = Math.max(...options.map((o) => o.diff));
        const lowest = options.filter((o) => o.diff === low);
        // Plusieurs voisins à égalité : une unité à chacun, seulement si le donneur reste au-dessus d'eux après le don.
        const give = low - lowest.length >= 1 ? 1 : 0;
        flows = options.map((o) => (lowest.includes(o) ? give : 0));
      }
      const total = flows.reduce((a, b) => a + b, 0);
      const alloc = flows.slice();
      if (!here.source && total > here.amount) {
        // Plus de demande que de fluide : partage proportionnel (symétrique), le reliquat reste sur place.
        for (let k = 0; k < alloc.length; k++) alloc[k] = Math.floor((here.amount * flows[k]!) / total);
      }
      options.forEach((o, j) => {
        if (alloc[j]! > 0) transfers.push({ from: key, to: keyOf(o.tx, y, o.tz), fx: x, fz: z, tx: o.tx, tz: o.tz, y, flow: alloc[j]! });
      });
    }
    if (transfers.length === 0) return;
    transfers.sort((a, b) => a.to - b.to || a.from - b.from);

    // Application sur des états en cache : chaque cellule n'est écrite qu'une fois, la conservation est exacte.
    interface State extends Cell {
      x: number;
      y: number;
      z: number;
      dirty: boolean;
      /** Quantité de départ de ce pas et ce qui en est déjà sorti : le don se calcule sur l'instantané, pas sur l'état en cours. */
      snap: number;
      given: number;
    }
    const states = new Map<number, State>();
    const stateOf = (x: number, y: number, z: number): State => {
      const k = keyOf(x, y, z);
      let st = states.get(k);
      if (!st) states.set(k, (st = { ...(() => { const c = this.read(x, y, z); return { ...c, snap: c.amount, given: 0 }; })(), x, y, z, dirty: false }));
      return st;
    };
    for (const t of transfers) {
      const src = stateOf(t.fx, t.y, t.fz);
      const dst = stateOf(t.tx, t.y, t.tz);
      if (src.kind !== "fluid" || !this.accepts(dst, src.fluid)) continue;
      const room = FLUID_LEVELS - (dst.kind === "empty" ? 0 : dst.amount);
      const moved = Math.min(t.flow, src.source ? Infinity : src.snap - src.given, room);
      if (moved <= 0) continue;
      if (dst.kind === "empty") {
        dst.kind = "fluid";
        dst.fluid = src.fluid;
        dst.amount = moved;
      } else dst.amount += moved;
      dst.dirty = true;
      if (!src.source) {
        src.amount -= moved;
        src.given += moved;
        if (src.amount <= 0) src.kind = "empty";
        src.dirty = true;
      }
    }
    for (const st of states.values()) if (st.dirty) this.write(st.x, st.y, st.z, st.fluid, st.kind === "fluid" ? st.amount : 0);
  }

  /** Premier pas (case voisine) du plus court chemin horizontal vers une case qui surplombe un vide (rayon limité), ou null. */
  private towardDrop(x: number, y: number, z: number, fluid: string): { tx: number; tz: number; diff: number } | null {
    const start = this.world.canon(x, z)!;
    const seen = new Set<number>([keyOf(start.x, y, start.z)]);
    let frontier: { x: number; z: number; first: { tx: number; tz: number } | null }[] = [{ x: start.x, z: start.z, first: null }];
    for (let depth = 0; depth < DROP_RADIUS && frontier.length > 0; depth++) {
      const next: typeof frontier = [];
      for (const node of frontier) {
        for (const [dx, dz] of HORIZONTAL) {
          const c = this.world.canon(node.x + dx, node.z + dz);
          if (!c) continue;
          const k = keyOf(c.x, y, c.z);
          if (seen.has(k)) continue;
          seen.add(k);
          const cell = this.read(c.x, y, c.z);
          if (!(cell.kind === "empty" || (cell.kind === "fluid" && cell.fluid === fluid))) continue;
          const first = node.first ?? { tx: c.x, tz: c.z };
          if (this.accepts(this.read(c.x, y - 1, c.z), fluid)) {
            const step = this.read(first.tx, y, first.tz);
            return this.accepts(step, fluid) ? { ...first, diff: 0 } : null;
          }
          next.push({ x: c.x, z: c.z, first });
        }
      }
      frontier = next;
    }
    return null;
  }

  /** Lave au contact de l'eau : la cellule de lave devient de l'obsidienne, l'eau voisine perd un niveau. */
  private react(x: number, y: number, z: number, here: Cell, hot: boolean): boolean {
    const neighbors: [number, number, number][] = [[x, y + 1, z], [x, y - 1, z], ...HORIZONTAL.map(([dx, dz]): [number, number, number] => [x + dx, y, z + dz])];
    for (const [nx, ny, nz] of neighbors) {
      const cell = this.read(nx, ny, nz);
      if (cell.kind !== "fluid" || cell.fluid === here.fluid) continue;
      const other = this.world.registry.fluidDef(cell.fluid)!;
      if (other.hot === hot) continue;
      const lavaCell = hot ? [x, y, z] : [nx, ny, nz];
      const waterCell = hot ? [nx, ny, nz] : [x, y, z];
      const water = hot ? cell : here;
      const c = this.world.canon(lavaCell[0]!, lavaCell[2]!)!;
      const obsidian = this.world.registry.require("base:obsidian");
      if (this.world.setBlock(c.x, lavaCell[1]!, c.z, obsidian)) {
        this.changes.set(keyOf(c.x, lavaCell[1]!, c.z), obsidian);
        this.activateAround(c.x, lavaCell[1]!, c.z);
      }
      if (!water.source) this.write(waterCell[0]!, waterCell[1]!, waterCell[2]!, water.fluid, water.amount - 1);
      return true;
    }
    return false;
  }
}
