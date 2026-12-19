import SandboxWorker from "./sandbox.worker?worker&inline";
import type { WorkerLike } from "./scripted";

/** Crée le Worker d'un mod scripté (spécifique au navigateur : absent des tests). */
export function createSandboxWorker(): WorkerLike {
  return new SandboxWorker() as unknown as WorkerLike;
}
