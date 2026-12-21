import { FLUID_LEVELS } from "./blocks";
import { WORLD_MIN_Y } from "./chunk";
import type { World } from "./world";

/** Niveau montré d'une cellule de fluide. */
export interface ShownFluid {
  fluid: string;
  /** 1..FLUID_LEVELS */
  level: number;
  source: boolean;
  /** Fluide qui tombe (ou coule dans une colonne) à travers cette cellule : elle est montrée pleine, remplie de haut en bas. */
  falling: boolean;
}

/** Une cellule doit rester en montée ce temps-là sans interruption avant que l'affichage la suive (les va-et-vient courts sont ignorés). */
export const RISE_DELAY = 0.2;
/** Une baisse (ou un vide) doit durer ce temps-là sans interruption avant d'être suivie. */
export const FALL_DELAY = 1;
/** Durée pour remplir une cellule de haut en bas (16/16) : vitesse fixe de l'animation. */
export const FILL_SECONDS = 0.4;
/** Écart d'apparition en dessous duquel deux cellules sont « simultanées » : l'une n'attend pas l'autre (un pas de simulation = 0,05 s). */
const SIMULTANEOUS = 0.06;
/** Une cellule en montée depuis plus longtemps que ça ne bloque plus les suivantes (évite qu'un affichage coincé fige tout). */
const STUCK_SECONDS = 6;

const B = 1 << 19;
const BIAS = 1 << 18;
const keyOf = (x: number, y: number, z: number): number => ((y - WORLD_MIN_Y) * B + z + BIAS) * B + x + BIAS;
const decode = (key: number): [number, number, number] => {
  const rest = Math.floor(key / B);
  return [(key % B) - BIAS, Math.floor(rest / B) + WORLD_MIN_Y, (rest % B) - BIAS];
};

const NEIGHBORS: readonly (readonly [number, number, number])[] = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];

interface DisplayCell {
  fluid: string;
  source: boolean;
  /** Niveau réel le plus récent (0 : la cellule est vide dans le monde). */
  real: number;
  /** Niveau que l'affichage vise : le niveau réel, ou plein si du fluide traverse la cellule (chute, colonne). */
  target: number;
  stream: boolean;
  /** Depuis quand le niveau réel est nul sans interruption (-1 : il ne l'est pas). */
  zero: number;
  /** Vrai tant que la cellule n'a pas fini son premier remplissage : elle fait alors attendre les cellules apparues après elle. */
  initial: boolean;
  /** Niveau montré au joueur. */
  shown: number;
  /** Sens de l'écart réel − montré (-1, 0, 1) et depuis quand il dure sans interruption. */
  dir: number;
  since: number;
  /** Première apparition réelle : l'ordre d'affichage suit l'ordre d'apparition. */
  first: number;
  /** Début de l'animation en cours (secondes) ou -1 ; niveau montré à ce moment-là et sens de l'animation. */
  anim: number;
  animFrom: number;
  animDir: number;
}

/**
 * Couche d'affichage des fluides, entre le monde (niveaux réels, qui oscillent à chaque pas de simulation) et le mailleur.
 * Chaque cellule a un niveau montré qui : ne suit une variation que si elle dure (montée 0,2 s, baisse 1 s) ; bouge à vitesse
 * fixe (16/16 en 0,4 s) ; et n'est animé qu'après les cellules voisines apparues avant lui (pente, puis colonne de haut en bas,
 * puis sol, puis couches). Les sources sont toujours montrées au niveau réel. Sans DOM : l'horloge est injectée.
 */
export class FluidDisplay {
  private cells = new Map<number, DisplayCell>();
  /** Cellules dont l'affichage n'est pas réglé (écart ou animation en cours). */
  private pending = new Set<number>();

  constructor(
    private world: World,
    private clock: () => number = () => performance.now() / 1000,
  ) {
    world.addChangeListener((x, y, z, previous, next) => this.observe(x, y, z, previous, next));
  }

  /** Nombre de cellules dont l'affichage n'est pas réglé. */
  get pendingCount(): number {
    return this.pending.size;
  }

  private canonKey(x: number, y: number, z: number): number | null {
    if (!this.world.contains(y)) return null;
    const c = this.world.canon(x, z);
    return c ? keyOf(c.x, y, c.z) : null;
  }

  private observe(x: number, y: number, z: number, previous: number, next: number): void {
    const key = keyOf(x, y, z);
    const reg = this.world.registry;
    const f = reg.get(next).fluid;
    let cell = this.cells.get(key);
    if (!f) {
      if (!cell) return;
      if (next !== 0) {
        this.cells.delete(key); // un bloc plein remplace le fluide
        this.pending.delete(key);
        this.touch(key);
        return;
      }
      this.setReal(key, cell, 0, this.clock());
      return;
    }
    const now = this.clock();
    if (!cell) {
      const before = reg.get(previous).fluid;
      // Une cellule jamais vue qui était déjà du fluide reste affichée telle quelle ; une apparition part de zéro.
      cell = { fluid: f.fluid, source: false, real: 0, target: 0, stream: false, zero: -1, initial: true, shown: before && before.fluid === f.fluid ? before.level : 0, dir: 0, since: now, first: now, anim: -1, animFrom: 0, animDir: 0 };
      this.cells.set(key, cell);
    } else if (cell.fluid !== f.fluid) {
      cell.fluid = f.fluid;
      cell.shown = 0;
      cell.first = now;
      cell.anim = -1;
    }
    cell.source = f.source === true;
    if (cell.source) {
      cell.real = cell.target = cell.shown = FLUID_LEVELS;
      cell.stream = false;
      cell.initial = false;
      cell.dir = 0;
      cell.anim = -1;
      this.pending.delete(key);
      this.touch(key);
      return;
    }
    this.setReal(key, cell, f.level, now);
  }

  private setReal(key: number, cell: DisplayCell, real: number, now: number): void {
    cell.real = real;
    this.retarget(key, cell, now);
    // Les cellules au-dessus et en dessous peuvent changer de cible (du fluide arrive ou part à côté d'elles).
    const [x, y, z] = decode(key);
    for (const dy of [1, -1]) {
      const k = this.canonKey(x, y + dy, z);
      const n = k === null ? undefined : this.cells.get(k);
      if (k !== null && n) this.retarget(k, n, now);
    }
  }

  /** Recalcule la cible d'une cellule (plein si du fluide traverse la cellule), puis le sens et l'ancienneté de l'écart. */
  private retarget(key: number, cell: DisplayCell, now: number): void {
    if (cell.source) return;
    const [x, y, z] = decode(key);
    const c = this.world.canon(x, z);
    if (!c) return;
    /** Fluide du même type dans la cellule au-dessus (dy = 1) ou en dessous (dy = -1), ou null. */
    const sameFluid = (dy: number): { level: number } | null => {
      if (!this.world.contains(y + dy)) return null;
      const n = this.cells.get(keyOf(c.x, y + dy, c.z));
      if (n) return n.fluid === cell.fluid && (n.shown > 0 || n.real > 0) ? { level: n.real } : null;
      const f = this.world.registry.get(this.world.getBlock(c.x, y + dy, c.z)).fluid;
      return f && f.fluid === cell.fluid ? { level: f.level } : null;
    };
    const belowBlock = this.world.contains(y - 1) ? this.world.getBlock(c.x, y - 1, c.z) : -1;
    const below = sameFluid(-1);
    const belowOpen = belowBlock === 0 || below !== null; // en dessous : du vide ou du fluide, la colonne continue
    cell.stream = cell.real > 0 && (sameFluid(1) !== null || belowOpen);
    if (cell.real > 0) cell.zero = -1;
    else if (cell.zero < 0) cell.zero = now;
    // Un niveau réel nul n'est suivi qu'au bout d'une seconde : un vide passager ne coupe pas le remplissage en cours.
    if (cell.real === 0 && cell.shown > 0 && now - cell.zero < FALL_DELAY) cell.stream = false;
    else cell.target = cell.real === 0 ? 0 : cell.stream ? FLUID_LEVELS : cell.real;
    const dir = Math.sign(cell.target - cell.shown);
    if (dir !== cell.dir) {
      cell.dir = dir;
      cell.since = dir < 0 && cell.real === 0 ? cell.zero : now; // la vidange compte depuis que la cellule est vide
    }
    if (dir === 0 && cell.anim < 0 && !(cell.real === 0 && cell.shown > 0)) this.pending.delete(key);
    else this.pending.add(key);
  }

  /** Remaillage du chunk de la cellule (et des voisins de bord) : son niveau montré a changé. */
  private touch(key: number): void {
    const [x, y, z] = decode(key);
    this.world.markDirtyAround(x, y, z);
  }

  /** Fluide montré dans la cellule (coordonnées du monde, tore compris), ou undefined si rien n'est montré. */
  levelAt(x: number, y: number, z: number): ShownFluid | undefined {
    if (!this.world.contains(y)) return undefined;
    const c = this.world.canon(x, z);
    if (!c) return undefined;
    const key = keyOf(c.x, y, c.z);
    let cell = this.cells.get(key);
    if (!cell) {
      // Cellule jamais observée : du fluide déjà présent (génération, chargement) est montré tel quel, sans animation.
      const f = this.world.registry.get(this.world.getBlock(c.x, y, c.z)).fluid;
      if (!f) return undefined;
      cell = { fluid: f.fluid, source: f.source === true, real: f.level, target: f.level, stream: false, zero: -1, initial: false, shown: f.level, dir: 0, since: 0, first: -Infinity, anim: -1, animFrom: 0, animDir: 0 };
      this.cells.set(key, cell);
    }
    return cell.shown > 0 ? { fluid: cell.fluid, level: cell.shown, source: cell.source, falling: cell.stream } : undefined;
  }

  /** Vrai si une cellule voisine apparue avant celle-ci est encore en montée : elle doit finir d'abord. */
  private blocked(x: number, y: number, z: number, cell: DisplayCell, now: number): boolean {
    for (const [dx, dy, dz] of NEIGHBORS) {
      const k = this.canonKey(x + dx, y + dy, z + dz);
      if (k === null) continue;
      const n = this.cells.get(k);
      if (!n || n.fluid !== cell.fluid || n.dir < 0 || !n.initial) continue;
      // Apparus presque en même temps, celle du dessus passe avant (la colonne se remplit de haut en bas).
      if (n.first >= cell.first - (dy === 1 ? -SIMULTANEOUS : SIMULTANEOUS)) continue;
      if (now - n.since > STUCK_SECONDS) continue;
      return true;
    }
    return false;
  }

  /** Fait avancer les animations ; à appeler une fois par frame. Remaille les chunks dont un niveau montré a changé. */
  update(now: number = this.clock()): void {
    if (this.pending.size === 0) return;
    const first = (k: number): number => this.cells.get(k)?.first ?? 0;
    const ordered = [...this.pending].sort((a, b) => (first(a) < first(b) ? -1 : first(a) > first(b) ? 1 : 0) || a - b);
    for (const key of ordered) {
      const cell = this.cells.get(key);
      if (!cell) {
        this.pending.delete(key);
        continue;
      }
      if (cell.anim >= 0) {
        if (Math.sign(cell.target - cell.shown) !== cell.animDir) cell.anim = -1; // arrivée, ou le niveau réel a changé de sens
        else {
          const steps = Math.floor(((now - cell.anim) * FLUID_LEVELS) / FILL_SECONDS);
          const next = cell.animDir > 0 ? Math.min(cell.target, cell.animFrom + steps) : Math.max(cell.target, cell.animFrom - steps);
          if (next !== cell.shown) {
            cell.shown = next;
            this.touch(key);
          }
          if (cell.shown === cell.target) cell.anim = -1;
        }
      }
      this.retarget(key, cell, now);
      const dir = cell.dir;
      if (cell.anim >= 0) continue;
      if (dir === 0) {
        if (cell.shown > 0) {
          cell.initial = false;
          if (cell.real > 0) this.pending.delete(key); // vide : reste suivie, le délai de vidange court
        } else if (now - cell.since > FALL_DELAY) {
          this.pending.delete(key);
          this.cells.delete(key); // vide et rien de montré depuis un moment : oubliée
          this.touch(key);
        }
        continue;
      }
      const [x, y, z] = decode(key);
      if (now - cell.since >= (dir > 0 ? RISE_DELAY : FALL_DELAY) && (dir < 0 || !this.blocked(x, y, z, cell, now))) {
        cell.anim = now;
        cell.animFrom = cell.shown;
        cell.animDir = dir;
      }
    }
  }
}
