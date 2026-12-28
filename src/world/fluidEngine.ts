import { FluidSim, type FluidChange, type Viewer } from "./fluids";
import { WaterSim, type WaterLimits } from "./water/waterSim";
import type { World } from "./world";

/** Les deux moteurs côte à côte : la nappe pour l'eau, l'ancien pour la lave et les fluides des mods. */
export class FluidEngine {
  readonly others: FluidSim;
  readonly water: WaterSim;

  constructor(private readonly world: World, limits?: Partial<WaterLimits>) {
    this.others = new FluidSim(world);
    this.water = new WaterSim(world, limits);
  }

  step(maxCells = 2048, viewers?: readonly Viewer[]): void {
    this.others.step(maxCells, viewers);
    this.water.step(maxCells, viewers);
  }

  /** Modifications des deux moteurs, avec le bloc actuel de chaque case (elle a pu changer depuis). */
  drainChanges(): FluidChange[] {
    return [...this.others.drainChanges(), ...this.water.drainChanges()].map((c) => ({ ...c, id: this.world.getBlock(c.x, c.y, c.z) }));
  }
}
