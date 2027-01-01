import { BlockRegistry, type RegistryOp } from "./blocks";
import { chunkKey } from "./chunk";
import { meshChunk, type MeshData } from "./mesher";
import { createTerrain, type TerrainSpec } from "./terrain";
import { World } from "./world";

/** Ce qu'il faut au Worker pour régénérer le monde : le relief et les déclarations du registre (mêmes ids que le jeu). */
export interface MeshSetup {
  terrain: TerrainSpec;
  registry: RegistryOp[];
}

/** Un chunk du voisinage et son journal de modifications complet (vide : chunk tel que généré). */
export interface AreaChunk {
  cx: number;
  cy: number;
  cz: number;
  edits: [number, number][];
  /** Chutes qui ne remplissent pas leurs cases (voir `falls.ts`). */
  falls: [number, number][];
}

/**
 * Maillage d'un chunk (coordonnées canoniques). `area` : le chunk et ses 26 voisins (canoniques, dans le monde), avec leur journal ;
 * le maillage ne lit rien au-delà. Le Worker n'a pas d'autre état que des chunks régénérés à partir de ces journaux.
 */
export interface MeshRequest {
  seq: number;
  cx: number;
  cy: number;
  cz: number;
  area: AreaChunk[];
}

export type MeshReply = { seq: number; data: MeshData } | { seq: number; error: string };

/** Chunks gardés en mémoire par le Worker au-delà de la demande en cours (les plus anciens sont déchargés). */
const KEEP = 4096;

/** Exécuteur des demandes de maillage (dans le Worker ; directement dans les tests). */
export function createMeshJob(setup: MeshSetup): (req: MeshRequest) => MeshData {
  const registry = BlockRegistry.fromOps(setup.registry);
  const { generate, topology } = createTerrain(setup.terrain, registry);
  const world = new World(registry, generate);
  world.topology = topology;
  /** Chunks dont la copie locale porte un journal (à remettre à zéro s'il n'est plus annoncé). */
  const edited = new Set<string>();
  /** Chunks touchés, du plus ancien au plus récent. */
  const touched = new Map<string, [number, number, number]>();

  return (req) => {
    for (const a of req.area) {
      const key = chunkKey(a.cx, a.cy, a.cz);
      // Journal annoncé, ou copie locale modifiée qui ne l'est plus : on repart du chunk généré avec le journal annoncé.
      if (a.edits.length > 0 || edited.has(key)) {
        world.replaceChunkEdits(a.cx, a.cy, a.cz, a.edits);
        if (a.edits.length > 0) edited.add(key);
        else edited.delete(key);
      }
      world.streams.replace(key, a.falls);
      touched.delete(key);
      touched.set(key, [a.cx, a.cy, a.cz]);
    }
    const data = meshChunk(world, world.getChunk(req.cx, req.cy, req.cz));
    world.takeDirty(); // personne ne les lit ici : ne pas les accumuler
    for (const [key, [cx, cy, cz]] of touched) {
      if (touched.size <= KEEP) break;
      touched.delete(key);
      if (edited.delete(key)) world.replaceChunkEdits(cx, cy, cz, []);
      else world.unloadChunk(cx, cy, cz);
    }
    return data;
  };
}
