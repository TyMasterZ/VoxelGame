import type { PlayerState } from "./protocol";

/** Joueur distant : dernier état reçu + état lissé pour l'affichage. */
export class RemotePlayer {
  /** Dernier état reçu. */
  target: PlayerState;
  /** État affiché (interpolé vers `target`). */
  shown: PlayerState;

  constructor(
    readonly id: number,
    readonly name: string,
    state: PlayerState,
  ) {
    this.target = { ...state };
    this.shown = { ...state };
  }

  setTarget(s: PlayerState): void {
    this.target = { ...s };
  }

  /** Lissage exponentiel indépendant du framerate (comble les 20 Hz d'envoi). */
  smooth(dt: number): void {
    const k = 1 - Math.exp(-dt * 18);
    const a = this.shown;
    const b = this.target;
    a.x += (b.x - a.x) * k;
    a.y += (b.y - a.y) * k;
    a.z += (b.z - a.z) * k;
    // Plus court chemin angulaire pour le lacet.
    let dyaw = (b.yaw - a.yaw) % (Math.PI * 2);
    if (dyaw > Math.PI) dyaw -= Math.PI * 2;
    else if (dyaw < -Math.PI) dyaw += Math.PI * 2;
    a.yaw += dyaw * k;
    a.pitch += (b.pitch - a.pitch) * k;
  }
}
