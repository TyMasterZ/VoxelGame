import type { BlockRegistry } from "./blocks";
import { CHUNK_SIZE, WORLD_MIN_Y, type Chunk } from "./chunk";

/** Dernier bloc plein du sol du monde de test (herbe). */
export const TEST_GROUND = 24;
/** Demi-côté du bassin : 9 × 9 blocs, centré sur le milieu du monde. */
export const TEST_BASIN_RADIUS = 4;
/** Profondeur d'eau du bassin, du niveau du sol vers le bas. */
export const TEST_BASIN_DEPTH = 4;

/**
 * Scénario « 2 blocs d'eau sur 18 cases », au sud du bassin (z > centre), creusé d'un bloc dans le sol : un canal de 2 cases contenant
 * 2 blocs d'eau (non sources), un bloc d'herbe qui les sépare d'une fosse vide de 3 × 5 = 15 cases. Casser le bloc d'herbe ouvre 18 cases :
 * les 2 blocs d'eau doivent les couvrir toutes (1/9 de bloc chacune). Renvoie "eau", "herbe", "vide" ou null hors du scénario.
 */
export function testScenarioCell(dx: number, dz: number): "eau" | "herbe" | "vide" | null {
  if (dz === 9 && (dx === -3 || dx === -2)) return "eau";
  if (dz === 9 && dx === -1) return "herbe";
  if (dx >= 0 && dx <= 2 && dz >= 7 && dz <= 11) return "vide";
  return null;
}

/**
 * Monde de test : dalle parfaitement plate (pierre, terre, herbe au niveau `TEST_GROUND`) avec, au centre, un bassin de
 * 9 × 9 blocs rempli de sources d'eau infinies, à fleur de sol, et le scénario `testScenarioCell`. Pas de relief, pas de mer, pas de minerai : de quoi
 * creuser et observer l'écoulement dans des conditions toujours identiques. Déterministe, donc rien à sauvegarder.
 */
export function createTestGenerator(registry: BlockRegistry, centerX: number, centerZ: number): (chunk: Chunk) => void {
  const water = registry.fluidBlock("base:water", "source");
  const grass = registry.require("base:grass");
  const dirt = registry.require("base:dirt");
  const stone = registry.require("base:stone");
  const finiteWater = registry.fluidBlock("base:water", 16);
  const floorY = TEST_GROUND - TEST_BASIN_DEPTH; // dernier bloc plein sous l'eau

  return (chunk) => {
    const baseY = chunk.cy * CHUNK_SIZE;
    if (baseY + CHUNK_SIZE <= WORLD_MIN_Y || baseY > TEST_GROUND) return;
    const yStart = Math.max(baseY, WORLD_MIN_Y);
    const yEnd = Math.min(TEST_GROUND, baseY + CHUNK_SIZE - 1);
    for (let lz = 0; lz < CHUNK_SIZE; lz++) {
      for (let lx = 0; lx < CHUNK_SIZE; lx++) {
        const wx = chunk.cx * CHUNK_SIZE + lx;
        const wz = chunk.cz * CHUNK_SIZE + lz;
        const inBasin = Math.abs(wx - centerX) <= TEST_BASIN_RADIUS && Math.abs(wz - centerZ) <= TEST_BASIN_RADIUS;
        for (let y = yStart; y <= yEnd; y++) {
          let id: number;
          if (inBasin) id = y > floorY ? water : stone;
          else id = y === TEST_GROUND ? grass : y >= TEST_GROUND - 3 ? dirt : stone;
          if (y === TEST_GROUND && !inBasin) {
            const cell = testScenarioCell(wx - centerX, wz - centerZ);
            if (cell === "eau") id = finiteWater;
            else if (cell === "vide") id = 0;
          }
          chunk.set(lx, y - baseY, lz, id);
        }
      }
    }
  };
}
