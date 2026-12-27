import { type MapBox, parseTestMap } from "../world/testMap";
import type { Box, MapModel } from "./model";

const URL_MAP = "/__carte";

async function request(url: string, body?: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(url, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
}

/**
 * Garde la page et le brouillon local identiques, dans les deux sens. Un seul échange à la fois : on lit le fichier, on fusionne ce
 * qui y a changé, puis on écrit s'il reste du travail local.
 */
export class MapSync {
  /** Carte officielle (celle de git et du jeu), à la dernière lecture. */
  official: MapBox[] = [];
  private rev = "";
  private savedRevision = 0;
  private busy = false;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stateTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private model: MapModel,
    private onStatus: (text: string, bad: boolean) => void,
    private onExternal: (changed: number, first: boolean) => void,
  ) {}

  get pending(): boolean {
    return this.busy || this.model.revision !== this.savedRevision;
  }

  /** À appeler après chaque changement local : enregistre un court instant plus tard. */
  touch(): void {
    if (this.model.revision === this.savedRevision) return;
    this.onStatus("Enregistrement…", false);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), 400);
  }

  /** Dit à Claude où l'on se trouve : sélection, curseur, bloc choisi (fichier `sim/out/editeur.json`). */
  tell(state: unknown): void {
    clearTimeout(this.stateTimer);
    this.stateTimer = setTimeout(() => void request(`${URL_MAP}/etat`, state).catch(() => {}), 500);
  }

  async run(): Promise<void> {
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    try {
      do {
        this.again = false;
        await this.exchange();
      } while (this.again);
      this.onStatus("Enregistré", false);
    } catch (e) {
      this.onStatus(`Non enregistré : ${e instanceof Error ? e.message : String(e)}`, true);
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.run(), 5000); // serveur arrêté ou fichier invalide : on réessaie, rien n'est perdu ici
    } finally {
      this.busy = false;
    }
  }

  /** Reporte le brouillon enregistré (ou sa partie dans `zone`) dans la carte officielle. Seulement à la demande du joueur. */
  async validate(zone: Box | null): Promise<void> {
    await this.run();
    while (this.busy) await new Promise((r) => setTimeout(r, 30));
    if (this.pending) throw new Error("Le brouillon n'est pas encore enregistré : réessayez");
    const { status, data } = await request(`${URL_MAP}/valider`, { rev: this.rev, zone });
    if (status !== 200) throw new Error(String(data.error));
    this.official = parseTestMap({ version: 1, boxes: data.official }).boxes;
  }

  private async exchange(): Promise<void> {
    const read = await request(URL_MAP);
    if (read.status !== 200) throw new Error(String(read.data.error));
    this.official = parseTestMap({ version: 1, boxes: read.data.official }).boxes;
    if (read.data.rev !== this.rev) {
      const first = this.rev === "";
      const clean = this.model.revision === this.savedRevision;
      const before = this.model.revision;
      const changed = this.model.merge(parseTestMap(read.data.map));
      if (clean) this.savedRevision = this.model.revision;
      this.rev = String(read.data.rev);
      if (first || this.model.revision !== before) this.onExternal(changed, first);
    }
    if (this.model.revision === this.savedRevision) return;
    const revision = this.model.revision;
    const snapshot = this.model.snapshot();
    const write = await request(URL_MAP, { rev: this.rev, map: this.model.export() });
    if (write.status === 409) {
      this.again = true; // modifié pendant l'échange : relire, fusionner, réécrire
      return;
    }
    if (write.status !== 200) throw new Error(String(write.data.error));
    this.rev = String(write.data.rev);
    this.savedRevision = revision;
    this.model.markSynced(snapshot);
    if (this.model.revision !== revision) this.again = true;
  }
}
