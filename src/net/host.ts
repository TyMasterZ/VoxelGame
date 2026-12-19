import { EYE_HEIGHT } from "../player/controller";
import { Game, REACH } from "../game";
import type { ModRef } from "../modding/api";
import { RateLimit } from "../modding/scripted";
import { CHUNK_HEIGHT, CHUNK_SIZE } from "../world/chunk";
import {
  MAX_PLAYERS,
  PROTOCOL_VERSION,
  type HostMsg,
  type PlayerInfo,
  type PlayerState,
  parseClientMsg,
  type ClientMsg,
  type StateTuple,
} from "./protocol";
import { RemotePlayer } from "./remotePlayers";
import type { Session } from "./session";
import type { Connection } from "./transport";

/** Marge sur la portée pour absorber la latence et les 20 Hz d'envoi de position. */
const REACH_SLACK = 4;
const SEND_INTERVAL = 0.05;
/** Silence (ms) au bout duquel un client est considéré perdu : une coupure réseau ne ferme pas toujours la liaison WebRTC. */
export const SILENCE_TIMEOUT_MS = 20_000;
const MAX_INVALID_MESSAGES = 50;

interface ClientEntry {
  conn: Connection;
  /** null tant que le `hello` n'a pas été accepté. */
  id: number | null;
  name: string;
  state: PlayerState | null;
  invalid: number;
  chatLimit: RateLimit;
  /** Date du dernier message reçu. */
  lastSeen: number;
}

/**
 * Hôte autoritaire : seul à modifier l'état du monde. Chaque intention d'un client est
 * validée (forme, portée, bloc connu) puis diffusée ; en cas de refus, le client reçoit
 * l'état réel du bloc pour annuler sa modification optimiste.
 */
export class HostSession implements Session {
  readonly mode = "host" as const;
  readonly localId = 0;
  readonly remotes = new Map<number, RemotePlayer>();
  /** Appelé quand un joueur arrive ou part. */
  onPlayersChanged?: () => void;
  onPlayerJoin?: (id: number, name: string) => void;
  onPlayerLeave?: (id: number, name: string) => void;
  onChatMessage?: (from: string, text: string) => void;
  /** Branché par la partie : traite une ligne de discussion (commandes de mods comprises). */
  onChatRequest?: (player: { id: number; name: string }, text: string) => void;

  private entries = new Set<ClientEntry>();
  private nextId = 1;
  private sinceSend = 0;

  constructor(
    private game: Game,
    readonly seed: number,
    readonly localName: string,
    /** Mods actifs, annoncés aux clients qui doivent avoir les mêmes. */
    private mods: ModRef[] = [],
  ) {}

  get playerCount(): number {
    return 1 + this.remotes.size;
  }

  /** Branche un nouveau pair (le premier message devra être `hello`). */
  addConnection(conn: Connection): void {
    const entry: ClientEntry = { conn, id: null, name: "", state: null, invalid: 0, chatLimit: new RateLimit(5, 3000), lastSeen: Date.now() };
    this.entries.add(entry);
    conn.onMessage((raw) => this.handle(entry, raw));
    conn.onClose(() => this.drop(entry));
  }

  sendChat(text: string): void {
    this.onChatRequest?.({ id: this.localId, name: this.localName }, text);
  }

  /** Diffuse un message à tous les joueurs (et l'affiche chez l'hôte). */
  say(from: string, text: string): void {
    this.broadcast({ t: "chat", from, text });
    this.onChatMessage?.(from, text);
  }

  onLocalEdit(x: number, y: number, z: number, blockId: number): void {
    this.broadcast({ t: "setBlock", x, y, z, b: this.game.world.registry.get(blockId).name });
  }

  tick(dt: number): void {
    const now = Date.now();
    for (const e of [...this.entries]) if (now - e.lastSeen > SILENCE_TIMEOUT_MS) e.conn.close();
    for (const r of this.remotes.values()) r.smooth(dt);
    this.sinceSend += dt;
    if (this.sinceSend < SEND_INTERVAL) return;
    this.sinceSend = 0;

    const all: StateTuple[] = [this.localTuple()];
    for (const e of this.ready()) all.push(tuple(e.id, e.state!));
    for (const e of this.ready()) {
      const others = all.filter((t) => t[0] !== e.id);
      // Envoyé même vide : sert de signe de vie pour le client.
      e.conn.send({ t: "states", s: others } satisfies HostMsg);
    }
  }

  dispose(): void {
    for (const e of [...this.entries]) e.conn.close();
    this.entries.clear();
    this.remotes.clear();
  }

  // --- interne -------------------------------------------------------------

  private ready(): (ClientEntry & { id: number; state: PlayerState })[] {
    return [...this.entries].filter((e): e is ClientEntry & { id: number; state: PlayerState } => e.id !== null && e.state !== null);
  }

  private localState(): PlayerState {
    const p = this.game.player;
    return { x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch };
  }

  private localTuple(): StateTuple {
    return tuple(this.localId, this.localState());
  }

  private broadcast(msg: HostMsg, exceptId?: number): void {
    for (const e of this.ready()) if (e.id !== exceptId) e.conn.send(msg);
  }

  private handle(entry: ClientEntry, raw: unknown): void {
    entry.lastSeen = Date.now();
    const msg = parseClientMsg(raw);
    if (!msg) {
      if (++entry.invalid > MAX_INVALID_MESSAGES) entry.conn.close();
      return;
    }
    if (entry.id === null) {
      if (msg.t === "hello") this.hello(entry, msg);
      else entry.conn.close(); // violation de protocole : rien avant `hello`
      return;
    }
    if (msg.t === "setBlock") this.setBlock(entry as ClientEntry & { id: number; state: PlayerState }, msg);
    else if (msg.t === "chat") {
      if (entry.chatLimit.take()) this.onChatRequest?.({ id: entry.id, name: entry.name }, msg.text);
    } else if (msg.t === "state") {
      entry.state = msg.s;
      this.remotes.get(entry.id)?.setTarget(msg.s);
    }
  }

  private hello(entry: ClientEntry, msg: Extract<ClientMsg, { t: "hello" }>): void {
    const refuse = (reason: string) => {
      entry.conn.send({ t: "reject", reason } satisfies HostMsg);
      entry.conn.close();
    };
    if (msg.v !== PROTOCOL_VERSION) return refuse("Version du protocole incompatible");
    if (this.playerCount >= MAX_PLAYERS) return refuse("Salle pleine");

    const world = this.game.world;
    const id = this.nextId++;
    const spawn = this.spawnState();
    entry.id = id;
    entry.name = msg.name;
    entry.state = spawn;

    const players: PlayerInfo[] = [{ id: this.localId, name: this.localName, state: this.localState() }];
    for (const e of this.ready()) if (e.id !== id) players.push({ id: e.id, name: e.name, state: e.state });
    const edits = [...world.allEdits()].map((e): [number, number, number, string] => [e.x, e.y, e.z, world.registry.get(e.id).name]);

    entry.conn.send({ t: "welcome", v: PROTOCOL_VERSION, id, seed: this.seed, players, edits, mods: this.mods } satisfies HostMsg);
    this.broadcast({ t: "join", p: { id, name: msg.name, state: spawn } }, id);
    this.remotes.set(id, new RemotePlayer(id, msg.name, spawn));
    this.onPlayersChanged?.();
    this.onPlayerJoin?.(id, msg.name);
  }

  private spawnState(): PlayerState {
    return { x: 0.5, y: Game.surfaceY(this.game.world, 0.5, 0.5), z: 0.5, yaw: 0, pitch: 0 };
  }

  private setBlock(entry: ClientEntry & { id: number; state: PlayerState }, msg: Extract<ClientMsg, { t: "setBlock" }>): void {
    const world = this.game.world;
    const { x, y, z } = msg;
    const s = entry.state;
    const dist = Math.hypot(x + 0.5 - s.x, y + 0.5 - (s.y + EYE_HEIGHT), z + 0.5 - s.z);
    const blockId = world.registry.idOf(msg.b);

    if (dist > REACH + REACH_SLACK || blockId === undefined || y < 0 || y >= CHUNK_HEIGHT) {
      this.correct(entry, x, y, z);
      return;
    }
    world.setBlock(x, y, z, blockId);
    this.broadcast({ t: "setBlock", x, y, z, b: msg.b }); // y compris l'émetteur : confirmation
  }

  /** Renvoie l'état réel du bloc pour annuler une modification optimiste refusée. */
  private correct(entry: ClientEntry, x: number, y: number, z: number): void {
    const world = this.game.world;
    if (y < 0 || y >= CHUNK_HEIGHT) return;
    // Ne jamais générer de chunk lointain à la demande d'un client.
    if (!world.hasChunk(Math.floor(x / CHUNK_SIZE), Math.floor(z / CHUNK_SIZE))) return;
    entry.conn.send({ t: "setBlock", x, y, z, b: world.registry.get(world.getBlock(x, y, z)).name } satisfies HostMsg);
  }

  private drop(entry: ClientEntry): void {
    if (!this.entries.delete(entry)) return;
    if (entry.id === null) return;
    this.remotes.delete(entry.id);
    this.broadcast({ t: "leave", id: entry.id });
    this.onPlayersChanged?.();
    this.onPlayerLeave?.(entry.id, entry.name);
  }
}

function tuple(id: number, s: PlayerState): StateTuple {
  return [id, s.x, s.y, s.z, s.yaw, s.pitch];
}
