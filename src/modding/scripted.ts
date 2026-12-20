import { type BlockSpec, MOD_EVENTS, type PlayerRef } from "./api";
import type { FromWorker, ToWorker } from "./messages";
import { type ModPackage, parseBlockSpec } from "./package";

/** Ce que le jeu fournit aux scripts. Appelé uniquement avec des arguments déjà validés. */
export interface ModServices {
  /** Vrai sur l'hôte et en solo : seuls eux peuvent modifier le monde. */
  isHost: boolean;
  /** Nom du bloc, ou null si le chunk n'est pas chargé. */
  getBlock(x: number, y: number, z: number): string | null;
  /** Faux si refusé (chunk non chargé, bloc inconnu, hors hauteur…). */
  setBlock(x: number, y: number, z: number, name: string): boolean;
  players(): PlayerRef[];
  say(modId: string, text: string): void;
  setHud(modId: string, id: string, text: string | null): void;
}

export interface WorkerLike {
  postMessage(msg: unknown): void;
  terminate(): void;
  onmessage: ((e: { data: unknown }) => void) | null;
  onerror: ((e: unknown) => void) | null;
}

export type ModLog = (modId: string, level: "info" | "error", text: string) => void;

const MAX_ERRORS = 20;
/** Messages du Worker par seconde, tous types confondus : au-delà, le mod sature le jeu et il est coupé. */
const MAX_MESSAGES_PER_SECOND = 4000;
const MAX_SETBLOCK_PER_SECOND = 2000;
/** Sans réponse à une sonde au bout de ce délai, le script est considéré bloqué et son Worker est arrêté. */
export const PING_TIMEOUT_MS = 5000;
/** Dès que le script tarde à répondre, on cesse de lui envoyer des événements (sa file grossirait sans limite). */
const EMIT_PAUSE_MS = 2000;
const MAX_HUD_IDS = 8;
const COORD_LIMIT = 1_000_000;
const HUD_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCoord = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && Math.abs(v) <= COORD_LIMIT;

/** Fenêtre glissante simple : au plus `max` événements par `windowMs`. */
export class RateLimit {
  private stamps: number[] = [];
  constructor(
    private max: number,
    private windowMs: number,
    private now: () => number = () => Date.now(),
  ) {}
  take(): boolean {
    const t = this.now();
    while (this.stamps.length > 0 && t - this.stamps[0]! >= this.windowMs) this.stamps.shift();
    if (this.stamps.length >= this.max) return false;
    this.stamps.push(t);
    return true;
  }
}

export interface ScriptedModOptions {
  createWorker: () => WorkerLike;
  log: ModLog;
  now?: () => number;
}

export interface InitResult {
  blocks: BlockSpec[];
  commands: { name: string; help: string }[];
}

/**
 * Un mod scripté vu du jeu : possède son Worker, valide tout ce qu'il envoie (le script est
 * du code tiers) et limite son débit. Un mod fautif est coupé sans affecter le jeu.
 */
export class ScriptedMod {
  readonly modId: string;
  private worker: WorkerLike | null = null;
  private services: ModServices | null = null;
  private subs = new Set<string>();
  private hudIds = new Set<string>();
  private errors = 0;
  private initState: { resolve: (r: InitResult) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  private commandCalls = new Map<number, (error?: string) => void>();
  private nextCall = 1;
  private setBlockLimit: RateLimit;
  private sayLimit: RateLimit;
  private messageLimit: RateLimit;
  private pingAt: number | null = null;
  private pingId = 0;
  private _disabled = false;

  constructor(
    private pkg: ModPackage,
    private opts: ScriptedModOptions,
  ) {
    this.modId = pkg.manifest.id;
    this.setBlockLimit = new RateLimit(MAX_SETBLOCK_PER_SECOND, 1000, opts.now);
    this.sayLimit = new RateLimit(20, 1000, opts.now);
    this.messageLimit = new RateLimit(MAX_MESSAGES_PER_SECOND, 1000, opts.now);
  }

  get disabled(): boolean {
    return this._disabled;
  }

  /** Charge le script et attend ses déclarations (blocs, commandes). */
  init(timeoutMs = 5000): Promise<InitResult> {
    return new Promise<InitResult>((resolve, reject) => {
      if (this.pkg.mainSource === null) return reject(new Error("Pas de main.js"));
      const worker = this.opts.createWorker();
      this.worker = worker;
      const timer = setTimeout(() => this.failInit(new Error(`init() n'a pas terminé en ${timeoutMs / 1000} s`)), timeoutMs);
      this.initState = { resolve, reject, timer };
      worker.onmessage = (e) => this.onMessage(e.data);
      worker.onerror = (e) => {
        const msg = isObj(e) && typeof e.message === "string" ? e.message : "erreur dans le Worker";
        this.opts.log(this.modId, "error", msg);
        if (this.initState) this.failInit(new Error(msg));
        else this.disable("le script a planté");
      };
      this.send({ t: "load", modId: this.modId, source: this.pkg.mainSource });
    });
  }

  attach(services: ModServices): void {
    this.services = services;
    this.send({ t: "attach", isHost: services.isHost });
  }

  /** Transmet un événement au script, seulement s'il l'a demandé. */
  emit(event: string, payload: Record<string, unknown>): void {
    if (this._disabled || !this.subs.has(event)) return;
    if (this.pingAt !== null && this.clock() - this.pingAt > EMIT_PAUSE_MS) return; // script bloqué : ne pas empiler d'événements
    this.send({ t: "event", name: event, payload });
  }

  /**
   * À appeler régulièrement : envoie une sonde et coupe le Worker s'il n'a pas répondu à la précédente
   * (boucle infinie dans le script : sinon il gèle son propre Worker sans que le jeu s'en aperçoive).
   */
  watch(): void {
    if (this._disabled || !this.worker || this.initState) return;
    const t = this.clock();
    if (this.pingAt !== null) {
      if (t - this.pingAt > PING_TIMEOUT_MS) this.disable("le script ne répond plus (boucle infinie ?)");
      return;
    }
    this.pingAt = t;
    this.send({ t: "ping", id: ++this.pingId });
  }

  private clock(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** Exécute une commande ; résout avec un message d'erreur, ou undefined si tout s'est bien passé. */
  runCommand(name: string, args: string[], player: { id: number; name: string }, timeoutMs = 5000): Promise<string | undefined> {
    return new Promise((resolve) => {
      if (this._disabled) return resolve("mod désactivé");
      const callId = this.nextCall++;
      const timer = setTimeout(() => {
        this.commandCalls.delete(callId);
        resolve(`délai dépassé (${timeoutMs / 1000} s)`);
      }, timeoutMs);
      this.commandCalls.set(callId, (error) => {
        clearTimeout(timer);
        resolve(error);
      });
      this.send({ t: "command", callId, name, args, player });
    });
  }

  dispose(): void {
    this._disabled = true;
    if (this.initState) this.failInit(new Error("arrêté"));
    this.worker?.terminate();
    this.worker = null;
    for (const done of this.commandCalls.values()) done("mod arrêté");
    this.commandCalls.clear();
    if (this.services) for (const id of this.hudIds) this.services.setHud(this.modId, id, null);
    this.hudIds.clear();
  }

  // --- interne -------------------------------------------------------------

  private send(msg: ToWorker): void {
    this.worker?.postMessage(msg);
  }

  private failInit(error: Error): void {
    const s = this.initState;
    if (!s) return;
    this.initState = null;
    clearTimeout(s.timer);
    this.worker?.terminate();
    this.worker = null;
    this._disabled = true;
    s.reject(error);
  }

  private disable(reason: string): void {
    if (this._disabled) return;
    this.opts.log(this.modId, "error", `Mod désactivé : ${reason}`);
    this.dispose();
  }

  private reply(callId: number, ok: boolean, value?: unknown, error?: string): void {
    this.send({ t: "reply", callId, ok, value, error });
  }

  private onMessage(raw: unknown): void {
    if (this._disabled && !this.initState) return;
    if (!isObj(raw) || typeof raw.t !== "string") return;
    if (!this.messageLimit.take()) return this.disable(`trop de messages (${MAX_MESSAGES_PER_SECOND} par seconde maximum)`);
    const msg = raw as unknown as FromWorker;
    switch (msg.t) {
      case "pong":
        if (msg.id === this.pingId) this.pingAt = null;
        return;
      case "ready":
        return this.onReady(msg);
      case "fatal":
        return this.failInit(new Error(typeof msg.error === "string" ? msg.error.slice(0, 300) : "échec de init()"));
      case "subscribe":
        if (typeof msg.event === "string" && (MOD_EVENTS as readonly string[]).includes(msg.event)) this.subs.add(msg.event);
        return;
      case "request":
        return this.onRequest(msg);
      case "hud":
        return this.onHud(msg);
      case "say":
        if (typeof msg.text === "string" && this.services && this.sayLimit.take()) this.services.say(this.modId, msg.text.slice(0, 200));
        return;
      case "log":
        if (typeof msg.text === "string") this.opts.log(this.modId, "info", msg.text.slice(0, 500));
        return;
      case "error":
        this.opts.log(this.modId, "error", `${String(msg.where).slice(0, 80)} : ${String(msg.error).slice(0, 300)}`);
        if (++this.errors >= MAX_ERRORS) this.disable(`${MAX_ERRORS} erreurs`);
        return;
      case "commandDone": {
        const done = typeof msg.callId === "number" ? this.commandCalls.get(msg.callId) : undefined;
        if (done) {
          this.commandCalls.delete(msg.callId);
          done(typeof msg.error === "string" ? msg.error.slice(0, 300) : undefined);
        }
        return;
      }
    }
  }

  private onReady(msg: Extract<FromWorker, { t: "ready" }>): void {
    const s = this.initState;
    if (!s) return;
    try {
      if (!Array.isArray(msg.blocks) || !Array.isArray(msg.commands)) throw new Error("réponse d'init invalide");
      const blocks = msg.blocks.map((b, i) => parseBlockSpec(b, `registerBlock #${i + 1}`));
      const names = new Set<string>();
      for (const b of [...this.pkg.blocks, ...blocks]) {
        if (names.has(b.name)) throw new Error(`bloc "${b.name}" déclaré deux fois`);
        names.add(b.name);
      }
      if (blocks.length > 64) throw new Error("64 blocs maximum par mod");
      const commands = msg.commands
        .filter((c) => isObj(c) && typeof c.name === "string" && typeof c.help === "string")
        .map((c) => ({ name: c.name, help: c.help }));
      this.initState = null;
      clearTimeout(s.timer);
      s.resolve({ blocks, commands });
    } catch (e) {
      this.failInit(e instanceof Error ? e : new Error(String(e)));
    }
  }

  private onRequest(msg: Extract<FromWorker, { t: "request" }>): void {
    const { callId, method, args } = msg;
    if (typeof callId !== "number" || !Array.isArray(args)) return;
    const services = this.services;
    if (!services) return this.reply(callId, false, undefined, "Monde indisponible (pendant init() ou hors partie)");
    try {
      if (method === "getBlock" && isCoord(args[0]) && isCoord(args[1]) && isCoord(args[2])) {
        return this.reply(callId, true, services.getBlock(args[0], args[1], args[2]));
      }
      if (method === "setBlock" && isCoord(args[0]) && isCoord(args[1]) && isCoord(args[2]) && typeof args[3] === "string" && args[3].length <= 64) {
        if (!services.isHost) return this.reply(callId, true, false);
        if (!this.setBlockLimit.take()) return this.reply(callId, false, undefined, `Trop de setBlock (${MAX_SETBLOCK_PER_SECOND} par seconde maximum)`);
        return this.reply(callId, true, services.setBlock(args[0], args[1], args[2], args[3]));
      }
      if (method === "players") return this.reply(callId, true, services.players());
      this.reply(callId, false, undefined, `Appel invalide : ${String(method).slice(0, 40)}`);
    } catch (e) {
      this.reply(callId, false, undefined, e instanceof Error ? e.message : String(e));
    }
  }

  private onHud(msg: Extract<FromWorker, { t: "hud" }>): void {
    if (!this.services || typeof msg.id !== "string" || !HUD_ID_RE.test(msg.id)) return;
    if (msg.text !== null && typeof msg.text !== "string") return;
    if (msg.text === null) {
      this.hudIds.delete(msg.id);
    } else {
      if (!this.hudIds.has(msg.id) && this.hudIds.size >= MAX_HUD_IDS) return;
      this.hudIds.add(msg.id);
    }
    this.services.setHud(this.modId, msg.id, msg.text === null ? null : msg.text.slice(0, 200));
  }
}
