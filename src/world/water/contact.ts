/**
 * Rencontre d'une nappe brûlante (lave) et d'une nappe froide (eau), comme dans Minecraft :
 * - de l'eau au-dessus ou à côté de la lave : la case de lave devient de l'obsidienne si c'est une source ou un bloc entier tout juste posé, de la
 *   pierre taillée si elle coule ;
 * - de l'eau sous la lave, qui n'en touche pas autrement : la case d'eau devient de la pierre, même une source ;
 * - un bloc de l'une posé dans la case même de l'autre, source ou bloc entier : de l'obsidienne.
 * L'eau ne perd rien d'autre. Un fluide qui coule réagit une fois arrivé à l'écran, donc un de ses battements après son bloc ; une source ou un
 * bloc posé, tout de suite. Seul un changement déclenche une réaction : de l'eau et de la lave voisines d'une carte restent telles quelles. Au
 * chargement d'une partie, la lave enregistrée est relue une fois : une réaction en attente n'est pas perdue.
 */
import { AIR, type BlockDef, FLUID_LEVELS } from "../blocks";
import { decode, HORIZONTAL, keyOf } from "../cellKey";
import type { FluidChange } from "../fluids";
import type { World } from "../world";
import { sheetProfile } from "./sheet";

/** Voisines d'une case, par une face. */
const AROUND: readonly (readonly [number, number, number])[] = [[0, 1, 0], ...HORIZONTAL.map(([dx, dz]) => [dx, 0, dz] as const), [0, -1, 0]];

export class Contacts {
  /** Cases à examiner : pas prévu, et ce qu'un joueur y a posé (`entier` : lave contre l'eau ; `dedans` : eau dans la lave, ou l'inverse). */
  private readonly due = new Map<number, { at: number; put?: "entier" | "dedans" }>();
  private changes: FluidChange[] = [];
  private tick = 0;

  /** `beatSteps` : pas d'un battement de l'eau. `flowing` : vrai pendant que les moteurs écrivent ; sinon le bloc est posé (joueur, mod). */
  constructor(private readonly world: World, private readonly beatSteps: number, private readonly flowing: () => boolean) {
    world.addChangeListener((x, y, z, previous, next) => this.changed(x, y, z, previous, next));
  }

  private kind(def: BlockDef): "hot" | "cold" | undefined {
    const fluid = def.fluid && this.world.registry.fluidDef(def.fluid.fluid)!;
    return fluid?.sheet ? (fluid.hot ? "hot" : "cold") : undefined;
  }

  private at(x: number, y: number, z: number): "hot" | "cold" | undefined {
    const id = this.world.getBlock(x, y, z);
    return id === AIR ? undefined : this.kind(this.world.registry.get(id));
  }

  private changed(x: number, y: number, z: number, previous: number, next: number): void {
    const { registry } = this.world;
    if (next === AIR) return;
    const def = registry.get(next);
    const kind = this.kind(def);
    if (!kind) return;
    const fluid = def.fluid!;
    const put = !this.flowing();
    const at = this.tick + (put || fluid.source ? 0 : this.beatOf(fluid.fluid));
    const before = registry.get(previous);
    if (put && fluid.level === FLUID_LEVELS && before.fluid?.level === FLUID_LEVELS && (this.kind(before) ?? kind) !== kind) this.expect(x, y, z, at, "dedans");
    if (kind === "hot") {
      if (AROUND.some(([dx, dy, dz]) => this.at(x + dx, y + dy, z + dz) === "cold")) this.expect(x, y, z, at, put && fluid.level === FLUID_LEVELS ? "entier" : undefined);
    } else {
      for (const [dx, dy, dz] of AROUND) if (this.at(x + dx, y + dy, z + dz) === "hot") this.expect(x + dx, y + dy, z + dz, at);
    }
  }

  /** Pas d'un battement de ce fluide. */
  private beatOf(fluid: string): number {
    return this.beatSteps * sheetProfile(this.world.registry.fluidDef(fluid)!.viscosity).every;
  }

  private expect(x: number, y: number, z: number, at: number, put?: "entier" | "dedans"): void {
    const c = this.world.canon(x, z);
    if (!c) return;
    const key = keyOf(c.x, y, c.z);
    const known = this.due.get(key);
    this.due.set(key, { at: Math.min(known?.at ?? at, at), put: known?.put ?? put });
  }

  /** À appeler à chaque pas, après les nappes. */
  step(): void {
    if (this.tick === 0) {
      for (const { x, y, z, id } of this.world.allEdits()) {
        const def = this.world.registry.get(id);
        if (this.kind(def) === "hot") this.expect(x, y, z, this.beatOf(def.fluid!.fluid));
      }
    }
    for (const [key, { at, put }] of this.due) {
      if (at > this.tick) continue;
      this.due.delete(key);
      this.react(...decode(key), put);
    }
    this.tick++;
  }

  private react(x: number, y: number, z: number, put?: "entier" | "dedans"): void {
    const { registry } = this.world;
    const kind = this.at(x, y, z);
    if (kind && put === "dedans") return this.write(x, y, z, "base:obsidian");
    if (kind !== "hot") return;
    const source = registry.get(this.world.getBlock(x, y, z)).fluid!.source === true;
    if (AROUND.some(([dx, dy, dz]) => dy >= 0 && this.at(x + dx, y + dy, z + dz) === "cold")) this.write(x, y, z, source || put ? "base:obsidian" : "base:cobblestone");
    else if (this.at(x, y - 1, z) === "cold") this.write(x, y - 1, z, "base:stone");
  }

  private write(x: number, y: number, z: number, name: string): void {
    const id = this.world.registry.require(name);
    if (this.world.setBlock(x, y, z, id)) this.changes.push({ x, y, z, id });
  }

  drainChanges(): FluidChange[] {
    return this.changes.length > 0 ? this.changes.splice(0) : this.changes;
  }
}
