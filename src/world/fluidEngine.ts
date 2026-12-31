import { keyOf } from "./cellKey";
import { FluidSim, type FluidChange, type Viewer } from "./fluids";
import { Contacts } from "./water/contact";
import { WATER } from "./water/terrain";
import { BEAT_STEPS, WaterSim, type WaterLimits } from "./water/waterSim";
import type { World } from "./world";

/** Les moteurs côte à côte : une nappe par fluide `sheet`, l'ancien pour les autres, et la rencontre de l'eau et de la lave. */
export class FluidEngine {
  readonly others: FluidSim;
  readonly water: WaterSim;
  /** Les nappes par nom de fluide, l'eau en premier. */
  readonly sheets: ReadonlyMap<string, WaterSim>;
  private readonly contacts: Contacts;
  private steps = 0;
  /** Vrai pendant que les moteurs écrivent : les autres modifications viennent d'un joueur ou d'un mod. */
  private flowing = false;

  constructor(private readonly world: World, limits?: Partial<WaterLimits>) {
    const { registry } = world;
    this.others = new FluidSim(world);
    this.water = new WaterSim(world, limits);
    const thick = registry.fluidNames.filter((name) => name !== WATER && registry.fluidDef(name)!.sheet);
    this.sheets = new Map([[WATER, this.water], ...thick.map((name): [string, WaterSim] => [name, new WaterSim(world, limits, name)])]);
    this.contacts = new Contacts(world, BEAT_STEPS, () => this.flowing);
    world.savedAs = (x, y, z, id) => {
      const sim = this.sheets.get(registry.get(id).fluid?.fluid ?? "");
      return sim?.savedAs(x, y, z, id) ?? id;
    };
  }

  step(maxCells = 2048, viewers?: readonly Viewer[]): void {
    this.flowing = true;
    try {
      this.others.step(maxCells, viewers);
      for (const sim of this.sheets.values()) if (this.steps % sim.profile.every === 0) sim.step(maxCells, viewers);
      this.contacts.step();
    } finally {
      this.flowing = false;
    }
    this.steps++;
  }

  /** Modifications de tous les moteurs, une par case, avec son bloc actuel (elle a pu changer depuis). */
  drainChanges(): FluidChange[] {
    const out = new Map<number, FluidChange>();
    for (const sim of [this.others, ...this.sheets.values(), this.contacts]) {
      for (const c of sim.drainChanges()) out.set(keyOf(c.x, c.y, c.z), { ...c, id: this.world.getBlock(c.x, c.y, c.z) });
    }
    return [...out.values()];
  }
}
