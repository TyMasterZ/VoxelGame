import type { WorkerLike } from "../modding/scripted";
import type { MeshData } from "../world/mesher";
import type { MeshReply, MeshRequest, MeshSetup } from "../world/meshJob";

/** Demandes en cours par Worker : assez pour qu'il ne chôme pas entre deux réponses, sans prendre de retard sur le joueur. */
const PER_WORKER = 4;

/**
 * Workers de maillage. Une demande part vers le Worker le moins chargé ; sa réponse revient par `onDone`. Si un Worker plante ou
 * renvoie une erreur, le groupe s'arrête (`failed`) : le rendu repasse au maillage sur le fil principal, sans rien perdre.
 */
export class MeshPool {
  private workers: { w: WorkerLike; busy: number }[] = [];
  private waiting = new Map<number, { worker: number; onDone: (data: MeshData) => void }>();
  private nextSeq = 1;
  failed = false;
  /** Appelé une fois, à l'arrêt du groupe (les demandes en cours sont perdues). */
  onFailure?: (reason: string) => void;

  constructor(createWorker: () => WorkerLike, setup: MeshSetup, size: number) {
    for (let i = 0; i < size; i++) {
      const w = createWorker();
      const index = i;
      w.onmessage = (e) => this.receive(index, e.data as MeshReply);
      w.onerror = (e) => this.fail(`Worker de maillage arrêté : ${(e as { message?: unknown })?.message ?? String(e)}`);
      w.postMessage({ setup });
      this.workers.push({ w, busy: 0 });
    }
  }

  /** Vrai si une demande peut partir maintenant. */
  get free(): boolean {
    return !this.failed && this.workers.some((x) => x.busy < PER_WORKER);
  }

  /** Nombre de demandes en cours. */
  get pending(): number {
    return this.waiting.size;
  }

  /** Envoie une demande (son numéro est attribué ici) ; renvoie ce numéro, ou 0 si rien n'est parti (groupe plein ou arrêté). */
  request(req: Omit<MeshRequest, "seq">, onDone: (data: MeshData) => void): number {
    if (!this.free) return 0;
    let best = 0;
    for (let i = 1; i < this.workers.length; i++) if (this.workers[i]!.busy < this.workers[best]!.busy) best = i;
    const seq = this.nextSeq++;
    this.workers[best]!.busy++;
    this.waiting.set(seq, { worker: best, onDone });
    this.workers[best]!.w.postMessage({ req: { ...req, seq } });
    return seq;
  }

  dispose(): void {
    for (const { w } of this.workers) w.terminate();
    this.workers = [];
    this.waiting.clear();
    this.failed = true;
  }

  private receive(worker: number, reply: MeshReply): void {
    if (this.failed) return;
    const w = this.waiting.get(reply.seq);
    if (!w || w.worker !== worker) return;
    this.waiting.delete(reply.seq);
    this.workers[worker]!.busy--;
    if ("error" in reply) this.fail(`Maillage impossible dans le Worker : ${reply.error}`);
    else w.onDone(reply.data);
  }

  private fail(reason: string): void {
    if (this.failed) return;
    this.dispose();
    this.onFailure?.(reason);
  }
}
