import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { formatTestMap, type MapBox, mergeBoxes, parseTestMap, publishBoxes, type TestMap, type Vec3 } from "../src/world/testMap";

export interface MapPaths {
  /** Carte officielle, suivie par git et lue par le jeu : jamais de notes, modifiée seulement par `validate`. */
  official: string;
  /** Brouillon de l'éditeur (blocs et notes), hors de git. */
  draft: string;
  /** Carte officielle sur laquelle le brouillon est fondé : permet d'y reporter ses nouveautés (git pull). Hors de git. */
  base: string;
}

export interface MapState {
  /** Version du contenu : à redonner pour écrire. */
  rev: string;
  map: TestMap;
  official: MapBox[];
}

const revOf = (text: string) => createHash("sha1").update(text).digest("hex");

/** Les deux cartes de test sur le disque : l'officielle et le brouillon local, qui n'existe qu'après la première modification. */
export class MapFiles {
  constructor(private paths: MapPaths) {}

  private load(path: string): { text: string; map: TestMap } {
    const text = readFileSync(path, "utf8");
    try {
      return { text, map: parseTestMap(JSON.parse(text)) };
    } catch (e) {
      throw new Error(`${path} : ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private store(path: string, map: TestMap, withNotes: boolean): string {
    const text = formatTestMap(map, withNotes);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return text;
  }

  /** Ce que l'éditeur affiche : le brouillon, mis à jour si la carte officielle a changé ; sans brouillon, la carte officielle. */
  read(): MapState {
    const official = this.load(this.paths.official);
    const boxes = official.map.boxes;
    if (!existsSync(this.paths.draft)) return { rev: revOf(`officielle ${official.text}`), map: { version: 1, boxes, notes: [] }, official: boxes };
    let draft = this.load(this.paths.draft);
    const base = existsSync(this.paths.base) ? this.load(this.paths.base).map.boxes : null;
    if (!base || JSON.stringify(base) !== JSON.stringify(boxes)) {
      if (base) {
        const map: TestMap = { ...draft.map, boxes: mergeBoxes(base, draft.map.boxes, boxes) };
        draft = { map, text: this.store(this.paths.draft, map, true) };
      }
      this.store(this.paths.base, official.map, false); // après le brouillon : interrompu ici, le report se refait sans dommage
    }
    return { rev: revOf(draft.text), map: draft.map, official: boxes };
  }

  /** Enregistre le brouillon ; null si la carte a changé depuis la lecture de `rev`. */
  save(rev: unknown, map: TestMap): { rev: string } | null {
    if (this.read().rev !== rev) return null;
    if (!existsSync(this.paths.draft)) this.store(this.paths.base, this.load(this.paths.official).map, false);
    return { rev: revOf(this.store(this.paths.draft, map, true)) };
  }

  /** Reporte le brouillon (ou sa seule partie dans `zone`) dans la carte officielle ; null si `rev` est dépassé. */
  validate(rev: unknown, zone: [Vec3, Vec3] | null): { official: MapBox[] } | null {
    const state = this.read();
    if (state.rev !== rev) return null;
    const next: TestMap = { version: 1, boxes: publishBoxes(state.official, state.map.boxes, zone), notes: [] };
    this.store(this.paths.official, next, false);
    if (existsSync(this.paths.draft)) this.store(this.paths.base, next, false);
    return { official: next.boxes };
  }
}
