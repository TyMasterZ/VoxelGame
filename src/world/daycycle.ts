/** Durée d'un jour complet (24 h de jeu), en secondes réelles. */
export const DAY_LENGTH_S = 600;
/** La journée commence à 7 h (plein jour) et la nuit à 21 h (nuit noire) ; une heure de transition de chaque côté. */
export const DAY_START_HOUR = 7;
export const NIGHT_START_HOUR = 21;
const TRANSITION_H = 1;
/** Phase au démarrage d'une nouvelle partie : début de la journée. */
export const START_PHASE = DAY_START_HOUR / 24;

export interface SavedTime {
  phase: number;
  frozen: boolean;
}

/** Horloge du jour, phase dans [0, 1) (0 = minuit, 0,5 = midi). L'hôte (ou le solo) fait foi ; les clients se recalent sur lui. */
export class DayClock {
  phase = START_PHASE;
  /** Horloge arrêtée (commande « /setDayNightCycle off ») : le ciel reste à la même heure. */
  frozen = false;

  advance(dt: number): void {
    if (this.frozen) return;
    this.set(this.phase + dt / DAY_LENGTH_S);
  }

  toSaved(): SavedTime {
    return { phase: this.phase, frozen: this.frozen };
  }

  load(saved: SavedTime): void {
    this.set(saved.phase);
    this.frozen = saved.frozen;
  }

  /** Recale la phase ; une valeur non finie est ignorée. */
  set(phase: number): void {
    if (!Number.isFinite(phase)) return;
    const p = phase % 1;
    this.phase = p < 0 ? p + 1 : p;
  }
}

export interface Sky {
  /** Couleur du ciel et du brouillard, 0xRRGGBB. */
  color: number;
  /** Intensité de la lumière hémisphérique (ambiante). */
  ambient: number;
  /** Intensité du soleil (ou de la lune, plus faible). */
  sun: number;
  /** Hauteur de l'astre dans [-1, 1] (négatif : nuit). */
  height: number;
  /** Position de l'astre sur son arc, en radians (0 = est, π = ouest ; la nuit, de π à 2π). */
  angle: number;
}

const NIGHT = [0x0a, 0x10, 0x30] as const;
const DAY = [0x87, 0xce, 0xeb] as const;
const DUSK = [0xe8, 0x80, 0x4a] as const;

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const smooth = (a: number, b: number, v: number) => {
  const t = clamp01((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const mix = (a: readonly number[], b: readonly number[], t: number) => a.map((v, i) => v + (b[i]! - v) * t) as [number, number, number];

const DAWN_START = DAY_START_HOUR - TRANSITION_H;
const DUSK_START = NIGHT_START_HOUR - TRANSITION_H;

/** Quantité de lumière (0 nuit noire, 1 plein jour) et force de la teinte de lever/coucher, pour une heure. */
function lightAt(hour: number): { light: number; tint: number } {
  if (hour >= DAY_START_HOUR && hour < DUSK_START) return { light: 1, tint: 0 };
  if (hour >= DAWN_START && hour < DAY_START_HOUR) return { light: smooth(DAWN_START, DAY_START_HOUR, hour), tint: Math.sin(Math.PI * (hour - DAWN_START) / TRANSITION_H) };
  if (hour >= DUSK_START && hour < NIGHT_START_HOUR) return { light: 1 - smooth(DUSK_START, NIGHT_START_HOUR, hour), tint: Math.sin(Math.PI * (hour - DUSK_START) / TRANSITION_H) };
  return { light: 0, tint: 0 };
}

/** Ciel et lumières pour une phase donnée. Pure : testable sans WebGL. */
export function skyAt(phase: number): Sky {
  const hour = (((phase % 1) + 1) % 1) * 24;
  const { light, tint } = lightAt(hour);
  const rgb = mix(mix(NIGHT, DAY, light), DUSK, tint * 0.55);
  const color = (Math.round(rgb[0]) << 16) | (Math.round(rgb[1]) << 8) | Math.round(rgb[2]);
  // Le soleil monte de 6 h à 21 h ; la lune occupe les 9 h restantes.
  const sunUp = hour >= DAWN_START && hour < NIGHT_START_HOUR;
  const sunSpan = NIGHT_START_HOUR - DAWN_START;
  const moonSpan = 24 - sunSpan;
  const t = sunUp ? (hour - DAWN_START) / sunSpan : ((hour - NIGHT_START_HOUR + 24) % 24) / moonSpan;
  return {
    color,
    ambient: 0.35 + 1.25 * light,
    sun: 0.15 + 1.05 * light,
    height: (sunUp ? 1 : -1) * Math.sin(Math.PI * t),
    angle: Math.PI * t + (sunUp ? 0 : Math.PI),
  };
}

/** Heure affichée « HH:MM » : la phase 0,5 est midi. */
export function formatTime(phase: number): string {
  const minutes = Math.floor(phase * 24 * 60) % (24 * 60);
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** Valeurs nommées de `/setDayTime`. */
export const TIME_NAMES = ["day", "night"];

/** Phase du jour pour « day » (7 h), « night » (21 h) ou une heure entière de 0 à 23 ; null si non reconnu. */
export function parseTime(text: string): number | null {
  const t = text.trim().toLowerCase();
  if (t === "day") return DAY_START_HOUR / 24;
  if (t === "night") return NIGHT_START_HOUR / 24;
  if (!/^\d{1,2}$/.test(t)) return null;
  const h = Number(t);
  return h <= 23 ? h / 24 : null;
}

/** Libellé du moment (« jour », « nuit »…) pour une phase. */
export function describePhase(phase: number): string {
  const hour = (((phase % 1) + 1) % 1) * 24;
  if (hour >= DAY_START_HOUR && hour < DUSK_START) return "jour";
  if (hour >= DAWN_START && hour < DAY_START_HOUR) return "aube";
  if (hour >= DUSK_START && hour < NIGHT_START_HOUR) return "crépuscule";
  return "nuit";
}
