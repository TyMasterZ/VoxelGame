import { createSandbox } from "../../src/modding/sandboxCore";
import type { WorkerLike } from "../../src/modding/scripted";

export type Mod = { default?: unknown; init?: unknown };
export type FakeWorker = WorkerLike & { terminated: boolean; raw(data: unknown): void };

/**
 * Workers simulés : même passage de messages qu'un vrai (copie structurée, asynchrone),
 * mais le module est fourni par `modules` (clé = source) ou par une fonction.
 */
export function fakeWorkers(modules: Record<string, Mod> | ((source: string) => Mod)) {
  const created: FakeWorker[] = [];
  const createWorker = (): WorkerLike => {
    const w: FakeWorker = {
      onmessage: null,
      onerror: null,
      terminated: false,
      postMessage(m) {
        const c = structuredClone(m);
        queueMicrotask(() => !w.terminated && sandbox.receive(c as never));
      },
      terminate() {
        w.terminated = true;
      },
      raw(data) {
        queueMicrotask(() => w.onmessage?.({ data }));
      },
    };
    const sandbox = createSandbox(
      (m) => queueMicrotask(() => !w.terminated && w.onmessage?.({ data: structuredClone(m) })),
      async (src) => {
        const mod = typeof modules === "function" ? modules(src) : modules[src];
        if (!mod) throw new Error(`source inconnue ${src}`);
        return mod;
      },
    );
    created.push(w);
    return w;
  };
  return { createWorker, created };
}

export const flush = () => new Promise((r) => setTimeout(r, 0));

/** Évalue un script `export default function init(api) {…}` sans passer par import(). */
export function evalModule(source: string): Mod {
  return { default: new Function(source.replace("export default", "return"))() };
}
