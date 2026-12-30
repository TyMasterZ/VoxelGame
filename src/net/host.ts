import { EYE_HEIGHT } from "../player/controller";
import { Game, REACH } from "../game";
import type { ModRef } from "../modding/api";
import { RateLimit } from "../modding/scripted";
import { FLUID_LEVELS } from "../world/blocks";
import { CHUNK_SIZE } from "../world/chunk";
import {
  MAX_BATCH_BYTES,
  MAX_BATCH_CELLS,
  MAX_BATCH_CHUNKS,
  type EditChunkMsg,
  MAX_NAME_LENGTH,
  MAX_PLAYERS,
  PROTOCOL_VERSION,
  type HostMsg,
  type PlayerInfo,
  type PlayerState,
  parseClientMsg,
  type ClientMsg,
  type StateTuple,
} from "./protocol";
import { DayClock } from "../world/daycycle";
import { nearest } from "../world/topology";
import { RemotePlayer } from "./remotePlayers";
import type { Session } from "./session";
import type { Connection } from "./transport";

/** Octets d'un nombre ou d'un texte dans un message JSON, virgule comprise. */
const digits = (value: number): number => String(value).length + 1;
const encodedSize = (text: string): number => new TextEncoder().encode(JSON.stringify(text)).length + 1;

/** Marge sur la portée pour absorber la latence et les 20 Hz d'envoi de position. */
const REACH_SLACK = 4;
const SEND_INTERVAL = 0.05;
/** Silence (ms) au bout duquel un client est considéré perdu : une coupure réseau ne ferme pas toujours la liaison WebRTC. */
export const SILENCE_TIMEOUT_MS = 20_000;
const MAX_INVALID_MESSAGES = 50;
/** Vitesse maximale crédible d'un joueur (m/s) : chute terminale 50 m/s, plus de la marge. */
export const MAX_PLAYER_SPEED = 60;
/** Réserve de départ (m) sur les déplacements : gigue réseau et sous-pas de la physique. */
export const POSITION_SLACK = 8;
/** Réserve maximale (m) : l'avance non utilisée qu'un joueur garde pour rattraper une latence irrégulière (2 s de vitesse maximale). */
export const POSITION_RESERVE = 2 * MAX_PLAYER_SPEED;
/** Modifications de blocs par seconde au-delà desquelles les demandes d'un client sont écartées. */
const EDITS_PER_SECOND = 40;
/** Messages par seconde (tous types) au-delà desquels un client est écarté. */
const MESSAGES_PER_SECOND = 200;
/** Connexions qui n'ont pas encore envoyé `hello` : nombre maximal et délai pour le faire. */
const MAX_PENDING = MAX_PLAYERS * 2;
export const HELLO_TIMEOUT_MS = 5_000;
/** Noms que personne ne peut prendre : ils sont ceux des messages système. */
const RESERVED_NAMES = new Set(["serveur", "server", "système", "systeme", "jeu", "mod", "mods"]);

/** Nom d'affichage sans doublon ni nom réservé : un homonyme reçoit un suffixe « (2) », « (3)… ». */
export function uniqueName(wanted: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((n) => n.toLowerCase()));
  const free = (n: string) => !used.has(n.toLowerCase()) && !RESERVED_NAMES.has(n.toLowerCase());
  if (free(wanted)) return wanted;
  for (let i = 2; ; i++) {
    const suffix = ` (${i})`;
    const candidate = wanted.slice(0, MAX_NAME_LENGTH - suffix.length) + suffix;
    if (free(candidate)) return candidate;
  }
}

interface ClientEntry {
  conn: Connection;
  /** null tant que le `hello` n'a pas été accepté. */
  id: number | null;
  name: string;
  state: PlayerState | null;
  /** Date de la dernière position acceptée (ms) : sert à borner la vitesse. */
  stateAt: number;
  /** Distance (m) permise en plus de ce que donne le temps écoulé : dépensée par les déplacements, rechargée par le temps. */
  reserve: number;
  connectedAt: number;
  invalid: number;
  chatLimit: RateLimit;
  editLimit: RateLimit;
  messageLimit: RateLimit;
  /** Date du dernier message reçu. */
  lastSeen: number;
  /** Synchronisation du journal en cours vers ce client : chunks modifiés restant à envoyer (plus proches d'abord). */
  sync: { keys: string[]; pos: number; from: number } | null;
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
  readonly clock = new DayClock();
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
    /** Horloge (ms), remplaçable pour les tests. */
    private now: () => number = () => Date.now(),
  ) {}

  get playerCount(): number {
    return 1 + this.remotes.size;
  }

  /** Branche un nouveau pair (le premier message devra être `hello`). */
  addConnection(conn: Connection): void {
    if ([...this.entries].filter((e) => e.id === null).length >= MAX_PENDING) {
      conn.close(); // trop de connexions qui n'ont pas dit bonjour
      return;
    }
    const now = this.now();
    const entry: ClientEntry = {
      conn,
      id: null,
      name: "",
      state: null,
      stateAt: now,
      reserve: POSITION_SLACK,
      connectedAt: now,
      invalid: 0,
      chatLimit: new RateLimit(5, 3000, this.now),
      editLimit: new RateLimit(EDITS_PER_SECOND, 1000, this.now),
      messageLimit: new RateLimit(MESSAGES_PER_SECOND, 1000, this.now),
      lastSeen: now,
      sync: null,
    };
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

  /** Diffuse les changements de la simulation de fluides, par lots de MAX_BATCH_CELLS cellules et de MAX_BATCH_BYTES octets au plus. */
  sendBlocks(changes: readonly { x: number; y: number; z: number; id: number }[]): void {
    const registry = this.game.world.registry;
    let names: string[] = [];
    let index = new Map<number, number>();
    let cells: number[] = [];
    let bytes = 0;
    for (const c of changes) {
      // La cellule, et le nom du bloc s'il est nouveau dans le lot.
      let size = digits(c.x) + digits(c.y) + digits(c.z) + digits(index.get(c.id) ?? names.length);
      if (!index.has(c.id)) size += encodedSize(registry.get(c.id).name);
      if (cells.length >= MAX_BATCH_CELLS * 4 || (cells.length > 0 && bytes + size > MAX_BATCH_BYTES)) {
        this.broadcast({ t: "blocks", names, cells });
        [names, index, cells, bytes] = [[], new Map(), [], 0];
        size = digits(c.x) + digits(c.y) + digits(c.z) + digits(0) + encodedSize(registry.get(c.id).name);
      }
      let n = index.get(c.id);
      if (n === undefined) {
        n = names.length;
        names.push(registry.get(c.id).name);
        index.set(c.id, n);
      }
      cells.push(c.x, c.y, c.z, n);
      bytes += size;
    }
    if (cells.length > 0) this.broadcast({ t: "blocks", names, cells });
  }

  tick(dt: number): void {
    this.clock.advance(dt);
    const now = this.now();
    for (const e of [...this.entries]) {
      if (now - e.lastSeen > SILENCE_TIMEOUT_MS || (e.id === null && now - e.connectedAt > HELLO_TIMEOUT_MS)) e.conn.close();
    }
    for (const r of this.remotes.values()) r.smooth(dt);
    for (const e of this.ready()) if (e.sync) this.syncStep(e);
    this.sinceSend += dt;
    if (this.sinceSend < SEND_INTERVAL) return;
    this.sinceSend = 0;

    const all: StateTuple[] = [this.localTuple()];
    for (const e of this.ready()) all.push(tuple(e.id, e.state!));
    for (const e of this.ready()) {
      const others = all.filter((t) => t[0] !== e.id);
      // Envoyé même vide : sert de signe de vie pour le client.
      e.conn.send({ t: "states", s: others, time: this.clock.phase } satisfies HostMsg);
    }
  }

  /**
   * Envoie au plus un lot de modifications : le journal est lu à l'envoi, donc jamais périmé par rapport aux modifications en direct déjà parties.
   * Un chunk trop gros pour un message part en plusieurs lots, dans l'ordre de ses cellules.
   */
  private syncStep(e: ClientEntry & { id: number }): void {
    const sync = e.sync!;
    const world = this.game.world;
    const names: string[] = [];
    const nameIndex = new Map<string, number>();
    const chunks: EditChunkMsg[] = [];
    let cells = 0;
    let bytes = 0;
    let full = false;
    while (!full && sync.pos < sync.keys.length && chunks.length < MAX_BATCH_CHUNKS) {
      const key = sync.keys[sync.pos]!;
      const list = world.chunkEdits(key).filter(([index]) => index >= sync.from).sort((a, b) => a[0] - b[0]);
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      const flat: number[] = [];
      bytes += digits(cx) + digits(cy) + digits(cz) + 6;
      for (const [index, id] of list) {
        const name = world.registry.get(id).name;
        let n = nameIndex.get(name);
        const size = digits(index) + digits(n ?? names.length) + (n === undefined ? encodedSize(name) : 0);
        if (cells > 0 && (cells >= MAX_BATCH_CELLS || bytes + size > MAX_BATCH_BYTES)) {
          full = true;
          break;
        }
        if (n === undefined) {
          n = names.length;
          names.push(name);
          nameIndex.set(name, n);
        }
        flat.push(index, n);
        bytes += size;
        cells++;
      }
      if (flat.length > 0) chunks.push([cx, cy, cz, flat]);
      if (!full) {
        sync.pos++;
        sync.from = 0;
      } else if (flat.length > 0) sync.from = flat[flat.length - 2]! + 1;
    }
    if (chunks.length > 0) e.conn.send({ t: "edits", names, chunks } satisfies HostMsg);
    if (sync.pos >= sync.keys.length) {
      e.sync = null;
      e.conn.send({ t: "syncDone" } satisfies HostMsg);
    }
  }

  /** Téléporte un joueur distant : sa position est recalée côté hôte (sinon son saut serait refusé) puis annoncée. */
  teleportRemote(id: number, x: number, z: number, yaw: number): void {
    const e = this.ready().find((c) => c.id === id);
    if (!e) return;
    const y = Game.surfaceY(this.game.world, x, z);
    e.state = { x, y, z, yaw, pitch: 0 };
    e.stateAt = this.now();
    e.reserve = POSITION_SLACK;
    this.remotes.get(id)?.setTarget(e.state);
    e.conn.send({ t: "tp", x, z, yaw } satisfies HostMsg);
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
    entry.lastSeen = this.now();
    if (!entry.messageLimit.take()) {
      if (++entry.invalid > MAX_INVALID_MESSAGES) entry.conn.close();
      return;
    }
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
      this.updateState(entry as ClientEntry & { id: number; state: PlayerState }, msg.s);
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
    const period = world.topology?.period ?? 0;
    // Pas de doublon ni de nom réservé : sinon un joueur peut se faire passer pour l'hôte ou pour un message système.
    const name = uniqueName(msg.name, [this.localName, ...this.ready().map((e) => e.name)]);
    entry.id = id;
    entry.name = name;
    entry.state = spawn;
    entry.stateAt = this.now();

    const players: PlayerInfo[] = [{ id: this.localId, name: this.localName, state: this.localState() }];
    for (const e of this.ready()) if (e.id !== id) players.push({ id: e.id, name: e.name, state: e.state });
    // Le journal part ensuite par lots, des chunks les plus proches du point d'apparition aux plus lointains.
    const [sx, sy, sz] = this.game.spawn;
    const scx = Math.floor(sx / CHUNK_SIZE);
    const scy = Math.floor(sy / CHUNK_SIZE);
    const scz = Math.floor(sz / CHUNK_SIZE);
    const keys = world.editedChunkKeys().map((key) => {
      const [cx, cy, cz] = key.split(",").map(Number) as [number, number, number];
      return { key, d: Math.hypot(cx - scx, cy - scy, cz - scz) };
    });
    keys.sort((a, b) => a.d - b.d);
    entry.sync = { keys: keys.map((k) => k.key), pos: 0, from: 0 };

    entry.conn.send({ t: "welcome", v: PROTOCOL_VERSION, id, seed: this.seed, ...(world.profile ? { world: world.profile } : {}), name, players, editChunks: keys.length, mods: this.mods } satisfies HostMsg);
    this.broadcast({ t: "join", p: { id, name, state: spawn } }, id);
    this.remotes.set(id, new RemotePlayer(id, name, spawn, period));
    this.onPlayersChanged?.();
    this.onPlayerJoin?.(id, name);
  }

  private spawnState(): PlayerState {
    const [x, y, z] = this.game.spawn;
    return { x, y, z, yaw: 0, pitch: 0 };
  }

  /** Accepte une position seulement si elle est atteignable à vitesse humaine depuis la précédente. */
  private updateState(entry: ClientEntry & { id: number; state: PlayerState }, s: PlayerState): void {
    const now = this.now();
    const available = entry.reserve + (MAX_PLAYER_SPEED * Math.max(0, now - entry.stateAt)) / 1000;
    // Sur un tore, passer le bord est un saut d'un côté du monde à l'autre : on mesure l'écart sur la copie la plus proche.
    const world = this.game.world;
    const period = world.topology?.period ?? 0;
    const moved = Math.hypot(nearest(s.x - entry.state.x, period), s.y - entry.state.y, nearest(s.z - entry.state.z, period));
    // Retour au point d'apparition (zone de sécurité, chute dans le vide) : seul saut accepté.
    const [sx, , sz] = this.game.spawn;
    const respawn = Math.hypot(nearest(s.x - sx, period), nearest(s.z - sz, period)) < 3;
    // Sous le fond ou au-dessus du plafond, même au point d'apparition.
    const outside = s.y < world.yMin - POSITION_SLACK || s.y > world.yMax + POSITION_SLACK;
    if (outside || (!respawn && moved > available)) {
      // Téléportation : la position est ignorée (date et réserve conservées, la tolérance grandit avec le temps).
      if (++entry.invalid > MAX_INVALID_MESSAGES) entry.conn.close();
      return;
    }
    entry.state = s;
    entry.stateAt = now;
    entry.reserve = moved > available ? POSITION_SLACK : Math.min(POSITION_RESERVE, available - moved);
    this.remotes.get(entry.id)?.setTarget(s);
  }

  private setBlock(entry: ClientEntry & { id: number; state: PlayerState }, msg: Extract<ClientMsg, { t: "setBlock" }>): void {
    const world = this.game.world;
    const { x, y, z } = msg;
    const s = entry.state;
    const period = world.topology?.period ?? 0;
    const dist = Math.hypot(nearest(x + 0.5 - s.x, period), y + 0.5 - (s.y + EYE_HEIGHT), nearest(z + 0.5 - s.z, period));
    const blockId = world.registry.idOf(msg.b);

    if (!entry.editLimit.take()) {
      // Écarté sans réponse (une correction par demande amplifierait l'abus) ; la persistance de l'abus déconnecte.
      if (++entry.invalid > MAX_INVALID_MESSAGES) entry.conn.close();
      return;
    }
    // Un client ne pose pas de bloc incassable ; d'un fluide, seulement la source ou un bloc plein (les autres niveaux sont calculés par l'hôte).
    const def = blockId === undefined ? undefined : world.registry.get(blockId);
    const forbidden = def?.unbreakable === true || (def?.fluid !== undefined && def.fluid.level !== FLUID_LEVELS);
    if (dist > REACH + REACH_SLACK || blockId === undefined || forbidden || !world.contains(y)) {
      this.correct(entry, x, y, z);
      return;
    }
    if (!world.setBlock(x, y, z, blockId)) {
      this.correct(entry, x, y, z); // bloc incassable, mur invisible ou déjà en place
      return;
    }
    this.broadcast({ t: "setBlock", x, y, z, b: msg.b }); // y compris l'émetteur : confirmation
  }

  /** Renvoie l'état réel du bloc pour annuler une modification optimiste refusée. */
  private correct(entry: ClientEntry, x: number, y: number, z: number): void {
    const world = this.game.world;
    if (!world.contains(y)) return;
    // Ne jamais générer de chunk lointain à la demande d'un client.
    if (!world.hasChunk(Math.floor(x / CHUNK_SIZE), Math.floor(y / CHUNK_SIZE), Math.floor(z / CHUNK_SIZE))) return;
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
