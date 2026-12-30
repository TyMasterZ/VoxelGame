import type { Game } from "../game";
import {
  MAX_PLAYERS,
  type HostMsg,
  PROTOCOL_VERSION,
  type ClientMsg,
  type WelcomeMsg,
  parseHostMsg,
} from "./protocol";
import { DayClock } from "../world/daycycle";
import { RemotePlayer } from "./remotePlayers";
import type { Session } from "./session";
import type { Connection } from "./transport";

const HANDSHAKE_TIMEOUT_MS = 10_000;
const SEND_INTERVAL = 0.05;
/** Silence (ms) de l'hôte au bout duquel la liaison est jugée perdue. */
export const SILENCE_TIMEOUT_MS = 20_000;

/**
 * Première étape côté client : `hello` → `welcome`. Le monde n'existe pas encore (il
 * dépend de la seed reçue) ; les messages arrivés après le welcome sont mis en file
 * jusqu'à `attach`.
 */
export class JoinRequest {
  readonly ready: Promise<WelcomeMsg>;
  private queue: HostMsg[] = [];
  private welcomed = false;
  private closed = false;

  constructor(
    private conn: Connection,
    private name: string,
    timeoutMs = HANDSHAKE_TIMEOUT_MS,
  ) {
    this.ready = new Promise<WelcomeMsg>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Délai dépassé : l'hôte ne répond pas"));
        conn.close();
      }, timeoutMs);
      const fail = (reason: string) => {
        clearTimeout(timer);
        reject(new Error(reason));
        conn.close();
      };
      conn.onMessage((raw) => {
        const msg = parseHostMsg(raw);
        if (!msg) return;
        if (this.welcomed) {
          this.queue.push(msg);
        } else if (msg.t === "reject") {
          fail(msg.reason);
        } else if (msg.t === "welcome") {
          if (msg.v !== PROTOCOL_VERSION) return fail("Version du protocole incompatible");
          this.welcomed = true;
          clearTimeout(timer);
          resolve(msg);
        }
      });
      conn.onClose(() => {
        this.closed = true;
        if (!this.welcomed) fail("Connexion fermée par l'hôte");
      });
    });
    conn.send({ t: "hello", v: PROTOCOL_VERSION, name } satisfies ClientMsg);
  }

  /** À appeler une fois le monde créé à partir de `welcome.seed`. */
  attach(game: Game, welcome: WelcomeMsg): ClientSession {
    return new ClientSession(this.conn, game, welcome, this.name, this.queue, this.closed);
  }
}

export class ClientSession implements Session {
  readonly mode = "client" as const;
  readonly localId: number;
  readonly remotes = new Map<number, RemotePlayer>();
  private sinceSend = 0;
  private lastSeen = Date.now();
  private closeListeners: ((reason: string) => void)[] = [];
  private closed = false;
  readonly localName: string;
  private period: number;
  readonly clock = new DayClock();
  /** Synchronisation du journal de l'hôte : lots reçus du plus proche au plus lointain. */
  syncTotal = 0;
  syncDoneChunks = 0;
  /** Chunks déjà reçus : un gros chunk arrive en plusieurs lots et ne compte qu'une fois. */
  private readonly syncKeys = new Set<string>();
  synced = false;
  onSyncProgress?: (done: number, total: number) => void;
  /** Fin de la synchronisation ; `skipped` = modifications ignorées car leur bloc est inconnu de ce client. */
  onSyncDone?: (skipped: number) => void;
  /** Modification en direct ignorée (bloc inconnu) : une fois par nom de bloc. */
  onEditSkipped?: (name: string) => void;
  private skippedNames = new Set<string>();
  private closeReason = "La partie a été fermée par l'hôte";
  /** Modifications du journal de l'hôte dont le bloc est inconnu localement (ne devrait pas arriver : mods vérifiés). */
  skippedEdits = 0;
  onChatMessage?: (from: string, text: string) => void;
  onPlayerJoin?: (id: number, name: string) => void;
  onPlayerLeave?: (id: number, name: string) => void;

  constructor(
    private conn: Connection,
    private game: Game,
    welcome: WelcomeMsg,
    requestedName: string,
    queued: HostMsg[],
    alreadyClosed: boolean,
  ) {
    this.period = game.world.topology?.period ?? 0;
    this.localId = welcome.id;
    this.localName = welcome.name ?? requestedName;
    this.syncTotal = welcome.editChunks;
    for (const p of welcome.players) {
      if (p.id !== this.localId) this.remotes.set(p.id, new RemotePlayer(p.id, p.name, p.state, this.period));
    }

    conn.onMessage((raw) => {
      this.lastSeen = Date.now();
      const msg = parseHostMsg(raw);
      if (msg) this.handle(msg);
    });
    conn.onClose(() => this.markClosed());
    for (const m of queued) this.handle(m);
    if (alreadyClosed) this.markClosed();
    this.sendState();
  }

  /** `fn` reçoit la raison de la fermeture subie (silence de l'hôte, erreur de liaison, fermeture par l'hôte). */
  onClosed(fn: (reason: string) => void): void {
    if (this.closed) fn(this.closeReason);
    else this.closeListeners.push(fn);
  }

  sendChat(text: string): void {
    this.conn.send({ t: "chat", text } satisfies ClientMsg);
  }

  onLocalEdit(x: number, y: number, z: number, blockId: number): void {
    this.conn.send({ t: "setBlock", x, y, z, b: this.game.world.registry.get(blockId).name } satisfies ClientMsg);
  }

  tick(dt: number): void {
    if (!this.closed && Date.now() - this.lastSeen > SILENCE_TIMEOUT_MS) {
      this.closeReason = "L'hôte ne répond plus (connexion perdue)";
      this.conn.close();
    }
    for (const r of this.remotes.values()) r.smooth(dt);
    this.sinceSend += dt;
    if (this.sinceSend >= SEND_INTERVAL) {
      this.sinceSend = 0;
      this.sendState();
    }
  }

  /** Départ volontaire : ne déclenche pas `onClosed` (réservé à une fermeture subie). */
  dispose(): void {
    this.closed = true;
    this.closeListeners = [];
    this.conn.close();
  }

  private sendState(): void {
    const p = this.game.player;
    this.conn.send({ t: "state", s: { x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch } } satisfies ClientMsg);
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.conn.failure) this.closeReason = this.conn.failure;
    for (const fn of this.closeListeners) fn(this.closeReason);
  }

  private applyBlock(x: number, y: number, z: number, name: string): boolean {
    const id = this.game.world.registry.idOf(name);
    if (id === undefined) {
      this.skippedEdits++;
      if (!this.skippedNames.has(name)) {
        this.skippedNames.add(name);
        this.onEditSkipped?.(name);
      }
      return false;
    }
    this.game.world.applyRemoteBlock(x, y, z, id);
    return true;
  }

  private applyEdits(names: string[], chunks: [number, number, number, number[]][]): void {
    const world = this.game.world;
    const ids = names.map((n) => world.registry.idOf(n));
    for (const [cx, cy, cz, flat] of chunks) {
      const cells: [number, number][] = [];
      for (let i = 0; i < flat.length; i += 2) {
        const id = ids[flat[i + 1]!];
        if (id === undefined) this.skippedEdits++;
        else cells.push([flat[i]!, id]);
      }
      world.restoreChunkEdits(cx, cy, cz, cells);
      this.syncKeys.add(`${cx},${cy},${cz}`);
    }
    this.syncDoneChunks = this.syncKeys.size;
    this.onSyncProgress?.(Math.min(this.syncDoneChunks, this.syncTotal), this.syncTotal);
  }

  private handle(msg: HostMsg): void {
    switch (msg.t) {
      case "setBlock":
        this.applyBlock(msg.x, msg.y, msg.z, msg.b);
        break;
      case "states":
        if (msg.time !== undefined) this.clock.set(msg.time);
        for (const [id, x, y, z, yaw, pitch] of msg.s) {
          if (id !== this.localId) this.remotes.get(id)?.setTarget({ x, y, z, yaw, pitch });
        }
        break;
      case "edits":
        this.applyEdits(msg.names, msg.chunks);
        break;
      case "blocks":
        for (let i = 0; i < msg.cells.length; i += 4) this.applyBlock(msg.cells[i]!, msg.cells[i + 1]!, msg.cells[i + 2]!, msg.names[msg.cells[i + 3]!]!);
        break;
      case "syncDone":
        this.synced = true;
        this.onSyncDone?.(this.skippedEdits);
        break;
      case "tp":
        this.game.teleport(msg.x, msg.z, msg.yaw);
        break;
      case "join":
        // Un hôte hostile ne peut pas faire grossir la liste sans limite.
        if (msg.p.id !== this.localId && (this.remotes.has(msg.p.id) || this.remotes.size < MAX_PLAYERS)) {
          this.remotes.set(msg.p.id, new RemotePlayer(msg.p.id, msg.p.name, msg.p.state, this.period));
          this.onPlayerJoin?.(msg.p.id, msg.p.name);
        }
        break;
      case "leave": {
        const gone = this.remotes.get(msg.id);
        this.remotes.delete(msg.id);
        if (gone) this.onPlayerLeave?.(gone.id, gone.name);
        break;
      }
      case "chat":
        this.onChatMessage?.(msg.from, msg.text);
        break;
      default:
        break; // welcome / reject hors handshake : ignorés
    }
  }
}
