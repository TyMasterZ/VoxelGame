/// Point d'entrée du Worker de maillage (jamais importé directement : voir meshWorkerFactory.ts).
import { createMeshJob, type MeshReply, type MeshRequest, type MeshSetup } from "../world/meshJob";

const ctx = self as unknown as {
  postMessage(m: unknown, transfer?: Transferable[]): void;
  onmessage: ((e: { data: unknown }) => void) | null;
};

let job: ReturnType<typeof createMeshJob> | null = null;

ctx.onmessage = (e) => {
  const m = e.data as { setup: MeshSetup } | { req: MeshRequest };
  if ("setup" in m) {
    job = createMeshJob(m.setup);
    return;
  }
  const { seq } = m.req;
  let reply: MeshReply;
  const transfer: Transferable[] = [];
  try {
    if (!job) throw new Error("Worker de maillage non initialisé");
    const data = job(m.req);
    // Les tableaux sont transférés (pas copiés) : chacun a son propre tampon.
    for (const a of [data.positions, data.normals, data.colors, data.uvs, data.indices]) transfer.push(a.buffer);
    if (data.springs) transfer.push(data.springs.buffer);
    if (data.fluid) for (const a of [data.fluid.positions, data.fluid.normals, data.fluid.colors, data.fluid.indices, data.fluid.tops, data.fluid.flows, data.fluid.traits, data.fluid.sheets, data.fluid.full, data.fluid.cells, data.fluid.wet, data.fluid.brief]) transfer.push(a.buffer);
    reply = { seq, data };
  } catch (err) {
    reply = { seq, error: err instanceof Error ? err.message : String(err) };
  }
  ctx.postMessage(reply, transfer);
};
