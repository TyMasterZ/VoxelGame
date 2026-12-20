import { API_VERSION, MOD_EVENTS, type ModApi, type ModEventName, type PlayerRef } from "./api";
import type { FromWorker, ToWorker } from "./messages";

export type ModuleLoader = (source: string) => Promise<{ default?: unknown; init?: unknown }>;

const COMMAND_RE = /^[a-z][a-z0-9_]{0,23}$/;
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Côté Worker : construit l'objet `api` donné au script et route les messages du jeu.
 * Indépendant de l'environnement (testable sans Worker) : `post` et `load` sont injectés.
 */
export function createSandbox(post: (m: FromWorker) => void, load: ModuleLoader) {
  let modId = "";
  let isHost = false;
  let initPhase = true;
  const blocks: unknown[] = [];
  const commands = new Map<string, { handler: (ctx: { player: { id: number; name: string }; args: string[] }) => unknown; help: string }>();
  const handlers = new Map<string, ((payload: Record<string, unknown>) => unknown)[]>();
  const pending = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
  let nextCall = 1;

  const request = <T>(method: string, args: unknown[]) =>
    new Promise<T>((resolve, reject) => {
      const callId = nextCall++;
      pending.set(callId, { resolve: resolve as (v: never) => void, reject });
      post({ t: "request", callId, method, args });
    });

  const guard = (where: string, fn: () => unknown) => {
    try {
      const r = fn();
      if (r instanceof Promise) r.catch((e) => post({ t: "error", where, error: errorText(e) }));
    } catch (e) {
      post({ t: "error", where, error: errorText(e) });
    }
  };

  const ui = Object.freeze({
    setHud: (id: string, text: string) => post({ t: "hud", id: String(id), text: String(text) }),
    clearHud: (id: string) => post({ t: "hud", id: String(id), text: null }),
  });

  const api: ModApi = Object.freeze({
    apiVersion: API_VERSION,
    get modId() {
      return modId;
    },
    get isHost() {
      return isHost;
    },
    registerBlock(def: Parameters<ModApi["registerBlock"]>[0]) {
      if (!initPhase) throw new Error("registerBlock n'est utilisable que pendant init()");
      blocks.push(def);
    },
    on(event: ModEventName, handler: (payload: Record<string, unknown>) => void) {
      if (!MOD_EVENTS.includes(event)) throw new Error(`Événement inconnu : ${String(event)}`);
      if (typeof handler !== "function") throw new Error("on(event, handler) : handler doit être une fonction");
      const list = handlers.get(event) ?? [];
      if (list.length === 0) post({ t: "subscribe", event });
      list.push(handler);
      handlers.set(event, list);
    },
    getBlock: (x: number, y: number, z: number) => request<string | null>("getBlock", [x, y, z]),
    setBlock: (x: number, y: number, z: number, name: string) => request<boolean>("setBlock", [x, y, z, name]),
    players: () => request<PlayerRef[]>("players", []),
    addCommand(name: string, handler: (ctx: { player: { id: number; name: string }; args: string[] }) => void | Promise<void>, help = "") {
      if (!initPhase) throw new Error("addCommand n'est utilisable que pendant init()");
      if (typeof name !== "string" || !COMMAND_RE.test(name)) throw new Error(`Nom de commande invalide : ${String(name)}`);
      if (typeof handler !== "function") throw new Error("addCommand : handler doit être une fonction");
      if (commands.has(name)) throw new Error(`Commande /${name} déjà définie par ce mod`);
      commands.set(name, { handler, help: String(help).slice(0, 120) });
    },
    say: (text: string) => post({ t: "say", text: String(text) }),
    ui,
    log: (...args: unknown[]) => post({ t: "log", text: args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ") }),
  });

  async function start(source: string) {
    try {
      const mod = await load(source);
      const init = mod.default ?? mod.init;
      if (typeof init !== "function") throw new Error("Le script doit exporter une fonction : export default function init(api) { … }");
      await init(api);
      initPhase = false;
      post({ t: "ready", blocks, commands: [...commands].map(([name, c]) => ({ name, help: c.help })) });
    } catch (e) {
      post({ t: "fatal", error: errorText(e) });
    }
  }

  function receive(msg: ToWorker): void {
    switch (msg.t) {
      case "load":
        modId = msg.modId;
        void start(msg.source);
        break;
      case "attach":
        isHost = msg.isHost;
        break;
      case "ping":
        post({ t: "pong", id: msg.id });
        break;
      case "event":
        for (const h of handlers.get(msg.name) ?? []) guard(`événement ${msg.name}`, () => h(msg.payload));
        break;
      case "command": {
        const cmd = commands.get(msg.name);
        if (!cmd) {
          post({ t: "commandDone", callId: msg.callId, error: `Commande inconnue : /${msg.name}` });
          break;
        }
        Promise.resolve()
          .then(() => cmd.handler({ player: msg.player, args: msg.args }))
          .then(() => post({ t: "commandDone", callId: msg.callId }))
          .catch((e) => post({ t: "commandDone", callId: msg.callId, error: errorText(e) }));
        break;
      }
      case "reply": {
        const p = pending.get(msg.callId);
        if (!p) break;
        pending.delete(msg.callId);
        if (msg.ok) p.resolve(msg.value as never);
        else p.reject(new Error(msg.error ?? "Appel refusé"));
        break;
      }
    }
  }

  return { receive };
}
