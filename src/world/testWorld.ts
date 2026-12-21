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

/** Hauteur maximale des reliefs de test (plateau, escalier). */
export const TEST_MAX_Y = 30;

/** Colonne de relief du monde de test : dernier bloc plein (`top`, en herbe) et fluide éventuel posé au-dessus (cases `from` à `to`). */
export interface TestColumn {
  top: number;
  fluid?: { from: number; to: number; kind: "source" | "finie" };
}

/**
 * Reliefs de test (coordonnées relatives au centre du monde), pour observer l'eau en topographie. Chaque scénario tient dans un seul
 * chunk d'eau ; l'écoulement est lancé en cassant la « vanne », un bloc d'herbe collé à la source (l'eau générée ne bouge qu'à côté d'un bloc modifié).
 * - Cascade (dx 18..30, dz 3..11) : plateau de 4 blocs, bassin de sources creusé dedans (dx 25..27, dz 6..8), canal de 2 cases vers le bord,
 *   vanne en (24, y 28, 7) ; l'eau tombe de 4 blocs dans un bassin d'arrivée creusé d'un bloc (dx 18..21, dz 5..9).
 * - Rivière en escalier (dx 33..46, dz 6..10) : source en (33, 24, 8), vanne en (34, 24, 8), canal d'une case de large dont le fond descend
 *   d'un bloc tous les 3 blocs (4 paliers), qui débouche dans un lac de 3 × 5 cases de 4 blocs de profondeur.
 * - Escalier (dx -15..-9, dz 2..8) : marches montantes d'un bloc de haut, pour y verser de l'eau à la main.
 * - Canal et fosse (dx 5..12, dz -1..1) : à l'est du bassin, vanne en (5, 24, 0), canal d'une case (dx 6..9) creusé d'un bloc, qui tombe dans une
 *   fosse de 3 × 3 cases et 4 blocs de profondeur (dx 10..12) : l'écoulement d'une source au sol vers un trou.
 * - Fosses vides (dz -9..-7) : une de 3 × 3 × 4 (dx 6..8) et un puits de 3 × 3 × 8 (dx 12..14), pour verser de l'eau à la main ou avec une source posée.
 */
export function testFeatureColumn(dx: number, dz: number): TestColumn | null {
  if (dx >= 22 && dx <= 30 && dz >= 3 && dz <= 11) {
    if (dx >= 25 && dx <= 27 && dz >= 6 && dz <= 8) return { top: 26, fluid: { from: 27, to: 28, kind: "source" } };
    if (dx <= 23 && dz === 7) return { top: 27 };
    return { top: 28 };
  }
  if (dx >= 18 && dx <= 21 && dz >= 5 && dz <= 9) return { top: TEST_GROUND - 1 };
  if (dx === 33 && dz === 8) return { top: TEST_GROUND - 1, fluid: { from: TEST_GROUND, to: TEST_GROUND, kind: "source" } };
  if (dx >= 44 && dx <= 46 && dz >= 6 && dz <= 10) return { top: TEST_GROUND - 4 };
  if (dz === 8 && dx >= 35 && dx <= 43) return { top: TEST_GROUND - 1 - Math.floor((dx - 35) / 3) };
  if (dx >= -15 && dx <= -9 && dz >= 2 && dz <= 8) return { top: TEST_GROUND + (dx + 15) };
  if (dx >= 6 && dx <= 9 && dz === 0) return { top: TEST_GROUND - 1 };
  if (dx >= 10 && dx <= 12 && dz >= -1 && dz <= 1) return { top: TEST_GROUND - 4 };
  if (dx >= 6 && dx <= 8 && dz >= -9 && dz <= -7) return { top: TEST_GROUND - 4 };
  if (dx >= 12 && dx <= 14 && dz >= -9 && dz <= -7) return { top: TEST_GROUND - 8 };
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
    if (baseY + CHUNK_SIZE <= WORLD_MIN_Y || baseY > TEST_MAX_Y) return;
    const yStart = Math.max(baseY, WORLD_MIN_Y);
    const yEnd = Math.min(TEST_MAX_Y, baseY + CHUNK_SIZE - 1);
    for (let lz = 0; lz < CHUNK_SIZE; lz++) {
      for (let lx = 0; lx < CHUNK_SIZE; lx++) {
        const wx = chunk.cx * CHUNK_SIZE + lx;
        const wz = chunk.cz * CHUNK_SIZE + lz;
        const inBasin = Math.abs(wx - centerX) <= TEST_BASIN_RADIUS && Math.abs(wz - centerZ) <= TEST_BASIN_RADIUS;
        const feature = inBasin ? null : testFeatureColumn(wx - centerX, wz - centerZ);
        const top = feature ? feature.top : TEST_GROUND;
        for (let y = yStart; y <= yEnd; y++) {
          if (feature) {
            if (feature.fluid && y >= feature.fluid.from && y <= feature.fluid.to) {
              chunk.set(lx, y - baseY, lz, feature.fluid.kind === "source" ? water : finiteWater);
            } else if (y <= top) {
              chunk.set(lx, y - baseY, lz, y === top ? grass : y >= top - 3 ? dirt : stone);
            }
            continue;
          }
          if (y > TEST_GROUND) continue;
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
