/**
 * Abstraction d'un lien point à point. Le jeu ne manipule jamais PeerJS directement :
 * la logique hôte/client est testable avec un lien mémoire (`memoryPair`).
 * `onMessage`/`onClose` remplacent le gestionnaire précédent.
 */
export interface Connection {
  /** Identifiant du pair distant (diagnostic). */
  readonly peerId: string;
  /** Cause d'une fermeture subie (erreur de liaison, envoi impossible), si connue. */
  readonly failure?: string;
  send(msg: unknown): void;
  close(): void;
  onMessage(fn: (msg: unknown) => void): void;
  onClose(fn: () => void): void;
}

class MemoryEnd implements Connection {
  other!: MemoryEnd;
  closed = false;
  private messageFn: (msg: unknown) => void = () => {};
  private closeFn: () => void = () => {};

  constructor(readonly peerId: string) {}

  send(msg: unknown): void {
    if (this.closed || this.other.closed) return;
    // structuredClone : comme un vrai lien, aucune référence partagée.
    this.other.messageFn(structuredClone(msg));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeFn();
    if (!this.other.closed) {
      this.other.closed = true;
      this.other.closeFn();
    }
  }

  onMessage(fn: (msg: unknown) => void): void {
    this.messageFn = fn;
  }

  onClose(fn: () => void): void {
    this.closeFn = fn;
  }
}

/** Deux extrémités reliées en mémoire (livraison synchrone), pour les tests. */
export function memoryPair(idA = "a", idB = "b"): [Connection, Connection] {
  const a = new MemoryEnd(idB);
  const b = new MemoryEnd(idA);
  a.other = b;
  b.other = a;
  return [a, b];
}
