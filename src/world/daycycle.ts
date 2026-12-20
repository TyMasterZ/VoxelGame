/** Durée d'un jour complet, en secondes réelles. */
export const DAY_LENGTH_S = 600;
/** Phase au démarrage : matin (0 = minuit, 0,25 = lever, 0,5 = midi, 0,75 = coucher). */
export const START_PHASE = 0.3;

export interface SavedTime {
  phase: number;
  frozen: boolean;
}

/** Horloge du jour, phase dans [0, 1). L'hôte (ou le solo) fait foi ; les clients se recalent sur lui. */
export class DayClock {
  phase = START_PHASE;
  /** Horloge arrêtée (commande « /cycle off ») : le ciel reste à la même heure. */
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
  /** Hauteur du soleil dans [-1, 1] (négatif : sous l'horizon). */
  height: number;
  /** Azimut du soleil, en radians. */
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

/** Ciel et lumières pour une phase donnée. Pure : testable sans WebGL. */
export function skyAt(phase: number): Sky {
  const height = Math.sin(2 * Math.PI * (phase - 0.25));
  const day = smooth(-0.12, 0.3, height);
  // Teinte chaude près de l'horizon (lever et coucher).
  const dusk = 1 - smooth(0, 0.35, Math.abs(height));
  let rgb = mix(NIGHT, DAY, day);
  rgb = mix(rgb, DUSK, dusk * 0.55 * (day > 0.02 ? 1 : 0.4));
  const color = (Math.round(rgb[0]) << 16) | (Math.round(rgb[1]) << 8) | Math.round(rgb[2]);
  return {
    color,
    ambient: 0.35 + 1.25 * day,
    sun: 0.15 + 1.05 * day,
    height,
    angle: 2 * Math.PI * phase,
  };
}

/** Heure affichée « HH:MM » : la phase 0,5 est midi, 0,25 le lever (6 h), 0,75 le coucher (18 h). */
export function formatTime(phase: number): string {
  const minutes = Math.floor(phase * 24 * 60) % (24 * 60);
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** Moments nommés, en heures. */
const NAMED_HOURS: Record<string, number> = {
  minuit: 0,
  aube: 6,
  lever: 6,
  matin: 8,
  jour: 9,
  midi: 12,
  "après-midi": 15,
  apresmidi: 15,
  crepuscule: 18,
  "crépuscule": 18,
  coucher: 18,
  soir: 19,
  nuit: 22,
};

/** Noms acceptés par `parseTime`, pour l'aide. */
export const TIME_NAMES = ["aube", "matin", "midi", "crépuscule", "nuit", "minuit"];

/** Phase du jour pour « midi », « 18:30 », « 7h » ou « 7h30 » ; null si non reconnu. */
export function parseTime(text: string): number | null {
  const t = text.trim().toLowerCase();
  const named = NAMED_HOURS[t];
  if (named !== undefined) return named / 24;
  const m = /^(\d{1,2})(?:[:h](\d{1,2})?)?$/.exec(t);
  if (!m) return null;
  const h = Number(m[1]);
  const min = m[2] === undefined ? 0 : Number(m[2]);
  if (h > 23 || min > 59) return null;
  return (h * 60 + min) / (24 * 60);
}

/** Libellé du moment (« jour », « nuit »…) pour une phase. */
export function describePhase(phase: number): string {
  const height = skyAt(phase).height;
  if (height > 0.3) return "jour";
  if (height > -0.2) return phase < 0.5 ? "aube" : "crépuscule";
  return "nuit";
}
