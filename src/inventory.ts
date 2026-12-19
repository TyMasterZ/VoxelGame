import { AIR, type BlockRegistry } from "./world/blocks";

export const HOTBAR_SIZE = 9;
export const INVENTORY_SIZE = 36; // 9 de hotbar (indices 0-8) puis 27 de réserve
export const MAX_STACK = 64;

export interface Stack {
  id: number;
  count: number;
}

/** Forme sauvegardée : nom namespacé du bloc (les ids numériques dépendent des mods) et quantité. */
export type SavedSlot = [name: string, count: number] | null;

/** Inventaire du joueur local : emplacements empilables, plus la pile « en main » de l'écran d'inventaire. */
export class Inventory {
  readonly slots: (Stack | null)[] = Array.from({ length: INVENTORY_SIZE }, () => null);
  /** Pile tenue par le curseur dans l'écran d'inventaire. */
  cursor: Stack | null = null;
  /** Incrémenté à chaque changement (l'affichage ne se redessine que s'il bouge). */
  revision = 0;

  /** Range `count` blocs : complète d'abord les piles existantes, puis les cases vides (hotbar d'abord). Renvoie le reste non rangé. */
  add(id: number, count = 1): number {
    if (id === AIR) return count;
    let left = count;
    for (const s of this.slots) {
      if (left <= 0) break;
      if (s && s.id === id && s.count < MAX_STACK) {
        const n = Math.min(left, MAX_STACK - s.count);
        s.count += n;
        left -= n;
      }
    }
    for (let i = 0; i < this.slots.length && left > 0; i++) {
      if (this.slots[i] === null) {
        const n = Math.min(left, MAX_STACK);
        this.slots[i] = { id, count: n };
        left -= n;
      }
    }
    if (left !== count) this.revision++;
    return left;
  }

  /** Retire un bloc de l'emplacement ; faux s'il est vide. */
  takeOne(slot: number): boolean {
    const s = this.slots[slot];
    if (!s) return false;
    if (--s.count <= 0) this.slots[slot] = null;
    this.revision++;
    return true;
  }

  /** Quantité totale d'un bloc (cases seulement, pas le curseur). */
  count(id: number): number {
    let n = 0;
    for (const s of this.slots) if (s?.id === id) n += s.count;
    return n;
  }

  /**
   * Clic sur un emplacement de l'écran d'inventaire.
   * Gauche : prendre / déposer / fusionner / échanger la pile entière.
   * Droite : prendre la moitié, ou déposer un seul bloc.
   */
  click(slot: number, button: "left" | "right"): void {
    if (slot < 0 || slot >= this.slots.length) return;
    const here = this.slots[slot] ?? null;
    const held = this.cursor;
    this.revision++;

    if (!held) {
      if (!here) return;
      if (button === "left") {
        this.cursor = here;
        this.slots[slot] = null;
      } else {
        const take = Math.ceil(here.count / 2);
        this.cursor = { id: here.id, count: take };
        here.count -= take;
        if (here.count === 0) this.slots[slot] = null;
      }
      return;
    }

    if (button === "right") {
      if (!here) {
        this.slots[slot] = { id: held.id, count: 1 };
        this.dropOneFromCursor();
      } else if (here.id === held.id && here.count < MAX_STACK) {
        here.count++;
        this.dropOneFromCursor();
      } else {
        this.swap(slot);
      }
      return;
    }

    if (here && here.id === held.id) {
      const n = Math.min(held.count, MAX_STACK - here.count);
      here.count += n;
      held.count -= n;
      if (held.count === 0) this.cursor = null;
      else if (n === 0) this.swap(slot);
    } else {
      this.swap(slot);
    }
  }

  private dropOneFromCursor(): void {
    if (this.cursor && --this.cursor.count <= 0) this.cursor = null;
  }

  private swap(slot: number): void {
    const here = this.slots[slot] ?? null;
    this.slots[slot] = this.cursor;
    this.cursor = here;
  }

  /** Remet la pile du curseur dans l'inventaire (fermeture de l'écran). Renvoie ce qui n'a pas pu être rangé. */
  releaseCursor(): number {
    const c = this.cursor;
    if (!c) return 0;
    this.cursor = null;
    this.revision++;
    return this.add(c.id, c.count);
  }

  toSaved(registry: BlockRegistry): SavedSlot[] {
    return this.slots.map((s) => (s ? [registry.get(s.id).name, s.count] : null));
  }

  /** Recharge une sauvegarde ; renvoie le nombre de piles ignorées (bloc d'un mod absent). */
  load(saved: readonly SavedSlot[], registry: BlockRegistry): number {
    let skipped = 0;
    this.slots.fill(null);
    this.cursor = null;
    saved.slice(0, INVENTORY_SIZE).forEach((s, i) => {
      if (!s) return;
      const id = registry.idOf(s[0]);
      if (id === undefined || id === AIR) skipped++;
      else this.slots[i] = { id, count: Math.max(1, Math.min(MAX_STACK, Math.floor(s[1]))) };
    });
    this.revision++;
    return skipped;
  }
}
