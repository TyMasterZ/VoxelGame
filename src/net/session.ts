import { DayClock } from "../world/daycycle";
import type { RemotePlayer } from "./remotePlayers";

/** Ce que la boucle de jeu voit d'une partie, qu'elle soit solo, hébergée ou rejointe. */
export interface Session {
  readonly mode: "solo" | "host" | "client";
  readonly localId: number;
  readonly localName: string;
  readonly remotes: ReadonlyMap<number, RemotePlayer>;
  /** Heure du jour : avance à chaque `tick`, l'hôte fait foi. */
  readonly clock: DayClock;
  /** Le joueur local vient de modifier un bloc. */
  onLocalEdit(x: number, y: number, z: number, blockId: number): void;
  /** Le joueur local envoie une ligne de discussion (ou une commande « /… »). */
  sendChat(text: string): void;
  /** Affichage d'un message de discussion reçu (ou émis localement par l'hôte). */
  onChatMessage?: (from: string, text: string) => void;
  /** Hôte et solo uniquement : branché par la partie pour traiter les lignes tapées (commandes de mods comprises). */
  onChatRequest?: (player: { id: number; name: string }, text: string) => void;
  /** Hôte et solo uniquement : diffuse un message à tous les joueurs. */
  say?(from: string, text: string): void;
  /** Client : synchronisation du journal de l'hôte (lots reçus / total, puis fin). */
  readonly synced?: boolean;
  onSyncProgress?: (done: number, total: number) => void;
  onSyncDone?: (skipped: number) => void;
  onEditSkipped?: (name: string) => void;
  /** Hôte uniquement : diffuse les changements de la simulation de fluides aux clients. */
  sendBlocks?(changes: readonly { x: number; y: number; z: number; id: number }[]): void;
  /** Hôte uniquement : téléporte un joueur distant. */
  teleportRemote?(id: number, x: number, z: number, yaw: number): void;
  /** Un joueur arrive / part (hôte et client). */
  onPlayerJoin?: (id: number, name: string) => void;
  onPlayerLeave?: (id: number, name: string) => void;
  /** Appelé à chaque frame : envois périodiques + lissage des joueurs distants. */
  tick(dt: number): void;
  dispose(): void;
}

export class SoloSession implements Session {
  readonly mode = "solo" as const;
  readonly localId = 0;
  readonly remotes = new Map<number, RemotePlayer>();
  readonly clock = new DayClock();
  onChatMessage?: (from: string, text: string) => void;
  /** Branché par la partie : traite la ligne (commandes de mods comprises). */
  onChatRequest?: (player: { id: number; name: string }, text: string) => void;
  constructor(readonly localName: string) {}
  sendChat(text: string): void {
    this.onChatRequest?.({ id: this.localId, name: this.localName }, text);
  }
  /** Diffusion (ici : affichage local). */
  say(from: string, text: string): void {
    this.onChatMessage?.(from, text);
  }
  onLocalEdit(): void {}
  tick(dt: number): void {
    this.clock.advance(dt);
  }
  dispose(): void {}
}
