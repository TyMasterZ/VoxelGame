import type { RemotePlayer } from "./remotePlayers";

/** Ce que la boucle de jeu voit d'une partie, qu'elle soit solo, hébergée ou rejointe. */
export interface Session {
  readonly mode: "solo" | "host" | "client";
  readonly localId: number;
  readonly localName: string;
  readonly remotes: ReadonlyMap<number, RemotePlayer>;
  /** Le joueur local vient de modifier un bloc. */
  onLocalEdit(x: number, y: number, z: number, blockId: number): void;
  /** Appelé à chaque frame : envois périodiques + lissage des joueurs distants. */
  tick(dt: number): void;
  dispose(): void;
}

export class SoloSession implements Session {
  readonly mode = "solo" as const;
  readonly localId = 0;
  readonly remotes = new Map<number, RemotePlayer>();
  constructor(readonly localName: string) {}
  onLocalEdit(): void {}
  tick(): void {}
  dispose(): void {}
}
