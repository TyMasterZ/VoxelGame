import MeshWorker from "./mesh.worker?worker&inline";
import type { WorkerLike } from "../modding/scripted";

/** Crée un Worker de maillage (spécifique au navigateur : absent des tests). */
export function createMeshWorker(): WorkerLike {
  return new MeshWorker() as unknown as WorkerLike;
}
