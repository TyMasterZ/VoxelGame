import { Peer, type DataConnection, type PeerOptions } from "peerjs";
import { generateCode, normalizeCode, peerIdFor } from "./roomCode";
import type { Connection } from "./transport";

const CONNECT_TIMEOUT_MS = 15_000;
const CODE_RETRIES = 8;
const RECONNECT_ATTEMPTS = 8;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

/**
 * Configuration du serveur de signalisation, surchargeable à la compilation (utile pour
 * la simulation multi-réseaux) : VITE_PEER_HOST, VITE_PEER_PORT, VITE_PEER_PATH,
 * VITE_PEER_SECURE ("true"), VITE_PEER_ICE (JSON : liste d'iceServers).
 * Sans rien : serveur public PeerJS et STUN/TURN par défaut.
 */
export function peerOptions(env: Record<string, string | undefined> = import.meta.env): PeerOptions {
  const opts: PeerOptions = { debug: 1 };
  if (env.VITE_PEER_HOST) opts.host = env.VITE_PEER_HOST;
  if (env.VITE_PEER_PORT) opts.port = Number(env.VITE_PEER_PORT);
  if (env.VITE_PEER_PATH) opts.path = env.VITE_PEER_PATH;
  if (env.VITE_PEER_SECURE) opts.secure = env.VITE_PEER_SECURE === "true";
  if (env.VITE_PEER_ICE) opts.config = { iceServers: JSON.parse(env.VITE_PEER_ICE) as RTCIceServer[] };
  return opts;
}

/** Message lisible pour une erreur PeerJS (les erreurs de Peer sont quasi toujours fatales). */
export function describePeerError(type: string): string {
  switch (type) {
    case "peer-unavailable":
      return "Salle introuvable : vérifiez le code, l'hôte doit être en ligne";
    case "network":
    case "socket-error":
    case "socket-closed":
    case "server-error":
      return "Serveur de connexion injoignable : vérifiez votre réseau";
    case "unavailable-id":
      return "Ce code de salle est déjà pris";
    case "browser-incompatible":
      return "Ce navigateur ne gère pas WebRTC";
    case "webrtc":
      return "Échec de la connexion directe (WebRTC) : un pare-feu ou un NAT bloque peut-être la liaison";
    case "ssl-unavailable":
      return "Connexion sécurisée indisponible sur le serveur";
    default:
      return `Erreur réseau (${type})`;
  }
}

/** Adapte une DataConnection PeerJS à l'interface `Connection` (envois mis en file jusqu'à l'ouverture). */
class PeerConnection implements Connection {
  private opened: boolean;
  private pending: unknown[] = [];
  private messageFn: (msg: unknown) => void = () => {};
  private closeFn: () => void = () => {};
  private closedNotified = false;
  failure?: string;

  constructor(private conn: DataConnection) {
    this.opened = conn.open;
    conn.on("open", () => {
      this.opened = true;
      for (const m of this.pending.splice(0)) this.sendNow(m);
    });
    conn.on("data", (data) => this.messageFn(data));
    conn.on("close", () => this.notifyClosed());
    conn.on("error", (err) => {
      console.warn("[net] erreur de connexion", err);
      this.failure ??= "Erreur de liaison avec l'hôte";
      this.notifyClosed();
    });
  }

  get peerId(): string {
    return this.conn.peer;
  }

  send(msg: unknown): void {
    if (this.opened) this.sendNow(msg);
    else this.pending.push(msg);
  }

  /** Un envoi qui lève (canal fermé entre-temps) ferme proprement la liaison au lieu de remonter dans la boucle de jeu. */
  private sendNow(msg: unknown): void {
    try {
      this.conn.send(msg);
    } catch (e) {
      console.warn("[net] envoi impossible", e);
      this.failure ??= "Envoi impossible : la liaison est rompue";
      this.notifyClosed();
    }
  }

  close(): void {
    this.conn.close();
    this.notifyClosed();
  }

  onMessage(fn: (msg: unknown) => void): void {
    this.messageFn = fn;
  }

  onClose(fn: () => void): void {
    this.closeFn = fn;
  }

  private notifyClosed(): void {
    if (this.closedNotified) return;
    this.closedNotified = true;
    this.closeFn();
  }
}

export interface HostedRoom {
  peer: Peer;
  code: string;
  /** Appelé pour chaque joueur qui se connecte. */
  onConnection(fn: (conn: Connection) => void): void;
  close(): void;
}

function openPeer(id: string | undefined): Promise<Peer> {
  return new Promise((resolve, reject) => {
    const peer = id ? new Peer(id, peerOptions()) : new Peer(peerOptions());
    const timer = setTimeout(() => {
      peer.destroy();
      reject(new Error("Serveur de connexion injoignable (délai dépassé)"));
    }, CONNECT_TIMEOUT_MS);
    peer.on("open", () => {
      clearTimeout(timer);
      resolve(peer);
    });
    peer.on("error", (err) => {
      clearTimeout(timer);
      peer.destroy();
      reject(Object.assign(new Error(describePeerError(err.type)), { peerType: err.type }));
    });
  });
}

/** Ouvre une salle avec un code court aléatoire (nouvel essai si le code est déjà pris). */
export async function hostRoom(): Promise<HostedRoom> {
  for (let attempt = 0; attempt < CODE_RETRIES; attempt++) {
    const code = generateCode();
    let peer: Peer;
    try {
      peer = await openPeer(peerIdFor(code));
    } catch (e) {
      if ((e as { peerType?: string }).peerType === "unavailable-id") continue;
      throw e;
    }
    let handler: (conn: Connection) => void = () => {};
    peer.on("connection", (conn) => handler(new PeerConnection(conn)));
    // Perte du serveur de signalisation : les liaisons existantes survivent, on se réenregistre
    // (avec temporisation croissante) pour pouvoir accueillir de nouveaux joueurs.
    let retries = 0;
    const reconnect = () => {
      if (peer.destroyed || !peer.disconnected) return;
      if (retries >= RECONNECT_ATTEMPTS) {
        console.warn("[net] serveur de connexion injoignable : la salle n'accepte plus de nouveaux joueurs");
        return;
      }
      const delay = Math.min(RECONNECT_BASE_MS * 2 ** retries++, RECONNECT_MAX_MS);
      setTimeout(() => {
        if (peer.destroyed || !peer.disconnected) return;
        try {
          peer.reconnect();
        } catch (e) {
          console.warn("[net] reconnexion refusée", e);
        }
        // Sans nouvel événement « open », on retente.
        setTimeout(reconnect, RECONNECT_BASE_MS);
      }, delay);
    };
    peer.on("disconnected", reconnect);
    peer.on("open", () => (retries = 0));
    peer.on("error", (err) => console.warn("[net] erreur de salle", err.type));
    return {
      peer,
      code,
      onConnection: (fn) => (handler = fn),
      close: () => peer.destroy(),
    };
  }
  throw new Error("Impossible de réserver un code de salle, réessayez");
}

export interface JoinedRoom {
  peer: Peer;
  conn: Connection;
}

/** Se connecte à la salle dont on a saisi le code. */
export async function joinRoom(input: string): Promise<JoinedRoom> {
  const code = normalizeCode(input);
  if (!code) throw new Error("Code de salle invalide (6 caractères)");
  const peer = await openPeer(undefined);

  return new Promise<JoinedRoom>((resolve, reject) => {
    const fail = (message: string) => {
      clearTimeout(timer);
      peer.destroy();
      reject(new Error(message));
    };
    const timer = setTimeout(() => fail("Délai dépassé : l'hôte ne répond pas"), CONNECT_TIMEOUT_MS);
    let settled = false;
    peer.on("error", (err) => {
      // Une fois la salle rejointe, une erreur tardive de signalisation ne doit pas détruire la partie.
      if (settled) console.warn("[net] erreur de signalisation après connexion", err.type);
      else fail(describePeerError(err.type));
    });
    const conn = peer.connect(peerIdFor(code), { reliable: true, serialization: "json" });
    conn.on("open", () => {
      clearTimeout(timer);
      settled = true;
      resolve({ peer, conn: new PeerConnection(conn) });
    });
    conn.on("error", (err) => !settled && fail(describePeerError((err as { type?: string }).type ?? "inconnue")));
  });
}
