/**
 * Protocole hôte autoritaire. Tout message reçu vient d'un pair non fiable : il est
 * validé strictement (`parseClientMsg` / `parseHostMsg`) avant toute utilisation.
 */
export const PROTOCOL_VERSION = 3;
export const MAX_CHAT_LENGTH = 200;
const MAX_MODS = 32;
export const MAX_PLAYERS = 8;
export const MAX_NAME_LENGTH = 16;
export const MAX_EDITS = 200_000;
const COORD_LIMIT = 1_000_000;
const MAX_BLOCK_NAME = 64;

import { parseProfile, type WorldProfile } from "../world/profile";
import { MOD_ID_RE, type ModRef, VERSION_RE } from "../modding/api";

export interface PlayerState {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
}

export interface PlayerInfo {
  id: number;
  name: string;
  state: PlayerState;
}

/** [x, y, z, nom namespacé du bloc] : les ids numériques ne sont jamais échangés. */
export type BlockEditMsg = [number, number, number, string];
/** [id joueur, x, y, z, yaw, pitch] */
export type StateTuple = [number, number, number, number, number, number];

export type ClientMsg =
  | { t: "hello"; v: number; name: string }
  | { t: "setBlock"; x: number; y: number; z: number; b: string }
  | { t: "state"; s: PlayerState }
  | { t: "chat"; text: string };

export interface WelcomeMsg {
  t: "welcome";
  v: number;
  id: number;
  seed: number;
  /** Nature et taille du monde de l'hôte (le client génère le même). */
  world?: WorldProfile;
  /** Pseudo attribué par l'hôte (peut différer de celui demandé : doublon, nom réservé). */
  name?: string;
  players: PlayerInfo[];
  edits: BlockEditMsg[];
  /** Mods actifs de l'hôte, dans l'ordre de chargement : le client doit avoir exactement les mêmes. */
  mods: ModRef[];
}

export type HostMsg =
  | WelcomeMsg
  | { t: "reject"; reason: string }
  | { t: "setBlock"; x: number; y: number; z: number; b: string }
  | { t: "states"; s: StateTuple[]; time?: number }
  | { t: "tp"; x: number; z: number; yaw: number }
  | { t: "join"; p: PlayerInfo }
  | { t: "leave"; id: number }
  | { t: "chat"; from: string; text: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isCoord = (v: unknown): v is number => isNum(v) && Number.isInteger(v) && Math.abs(v) <= COORD_LIMIT;
const isPos = (v: unknown): v is number => isNum(v) && Math.abs(v) <= COORD_LIMIT;
const isAngle = (v: unknown): v is number => isNum(v) && Math.abs(v) <= 1e4;
const isBlockName = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_BLOCK_NAME;
const isId = (v: unknown): v is number => isNum(v) && Number.isInteger(v) && v >= 0 && v < 1_000_000;

/** Nom d'affichage nettoyé : sans caractères de contrôle, borné, jamais vide. */
export function sanitizeName(raw: unknown): string {
  const s = typeof raw === "string" ? raw.replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, MAX_NAME_LENGTH) : "";
  return s.length > 0 ? s : "Joueur";
}

function parseState(v: unknown): PlayerState | null {
  if (!isObj(v)) return null;
  const { x, y, z, yaw, pitch } = v;
  if (!isPos(x) || !isPos(y) || !isPos(z) || !isAngle(yaw) || !isAngle(pitch)) return null;
  return { x, y, z, yaw, pitch };
}

function parseInfo(v: unknown): PlayerInfo | null {
  if (!isObj(v) || !isId(v.id) || typeof v.name !== "string") return null;
  const state = parseState(v.state);
  if (!state) return null;
  return { id: v.id, name: sanitizeName(v.name), state };
}

export function parseClientMsg(raw: unknown): ClientMsg | null {
  if (!isObj(raw)) return null;
  switch (raw.t) {
    case "hello":
      return isNum(raw.v) && typeof raw.name === "string" ? { t: "hello", v: raw.v, name: sanitizeName(raw.name) } : null;
    case "setBlock":
      return isCoord(raw.x) && isCoord(raw.y) && isCoord(raw.z) && isBlockName(raw.b)
        ? { t: "setBlock", x: raw.x, y: raw.y, z: raw.z, b: raw.b }
        : null;
    case "state": {
      const s = parseState(raw.s);
      return s ? { t: "state", s } : null;
    }
    case "chat": {
      const text = cleanChat(raw.text);
      return text ? { t: "chat", text } : null;
    }
    default:
      return null;
  }
}

/** Texte de discussion : sans caractères de contrôle, borné ; null si vide ou non textuel. */
export function cleanChat(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_CHAT_LENGTH);
  return t.length > 0 ? t : null;
}

function parseMods(v: unknown): ModRef[] | null {
  if (!Array.isArray(v) || v.length > MAX_MODS) return null;
  const out: ModRef[] = [];
  for (const m of v) {
    if (!isObj(m) || typeof m.id !== "string" || !MOD_ID_RE.test(m.id) || typeof m.version !== "string" || !VERSION_RE.test(m.version) || typeof m.hash !== "string" || !/^[0-9a-f]{64}$/.test(m.hash)) return null;
    out.push({ id: m.id, version: m.version, hash: m.hash });
  }
  return out;
}

export function parseHostMsg(raw: unknown): HostMsg | null {
  if (!isObj(raw)) return null;
  switch (raw.t) {
    case "welcome": {
      if (!isNum(raw.v) || !isId(raw.id) || !isNum(raw.seed) || !Array.isArray(raw.players) || !Array.isArray(raw.edits)) return null;
      if (raw.players.length > MAX_PLAYERS || raw.edits.length > MAX_EDITS) return null;
      const players: PlayerInfo[] = [];
      for (const p of raw.players) {
        const info = parseInfo(p);
        if (!info) return null;
        players.push(info);
      }
      const edits: BlockEditMsg[] = [];
      for (const e of raw.edits) {
        if (!Array.isArray(e) || e.length !== 4 || !isCoord(e[0]) || !isCoord(e[1]) || !isCoord(e[2]) || !isBlockName(e[3])) return null;
        edits.push([e[0], e[1], e[2], e[3]]);
      }
      const mods = parseMods(raw.mods ?? []);
      if (!mods) return null;
      const world = raw.world === undefined ? undefined : parseProfile(raw.world);
      if (world === null) return null;
      const name = typeof raw.name === "string" ? sanitizeName(raw.name) : undefined;
      return { t: "welcome", v: raw.v, id: raw.id, seed: raw.seed | 0, ...(world ? { world } : {}), ...(name ? { name } : {}), players, edits, mods };
    }
    case "reject":
      return typeof raw.reason === "string" ? { t: "reject", reason: raw.reason.slice(0, 200) } : null;
    case "setBlock":
      return isCoord(raw.x) && isCoord(raw.y) && isCoord(raw.z) && isBlockName(raw.b)
        ? { t: "setBlock", x: raw.x, y: raw.y, z: raw.z, b: raw.b }
        : null;
    case "states": {
      if (!Array.isArray(raw.s) || raw.s.length > MAX_PLAYERS) return null;
      const s: StateTuple[] = [];
      for (const t of raw.s) {
        if (!Array.isArray(t) || t.length !== 6 || !isId(t[0]) || !isPos(t[1]) || !isPos(t[2]) || !isPos(t[3]) || !isAngle(t[4]) || !isAngle(t[5])) return null;
        s.push([t[0], t[1], t[2], t[3], t[4], t[5]]);
      }
      // Phase du jour de l'hôte (optionnelle : un hôte plus ancien n'en envoie pas).
      const time = isNum(raw.time) && raw.time >= 0 && raw.time <= 1 ? raw.time : undefined;
      return { t: "states", s, ...(time !== undefined ? { time } : {}) };
    }
    case "tp":
      return isPos(raw.x) && isPos(raw.z) && isAngle(raw.yaw) ? { t: "tp", x: raw.x, z: raw.z, yaw: raw.yaw } : null;
    case "join": {
      const p = parseInfo(raw.p);
      return p ? { t: "join", p } : null;
    }
    case "leave":
      return isId(raw.id) ? { t: "leave", id: raw.id } : null;
    case "chat": {
      const text = cleanChat(raw.text);
      return typeof raw.from === "string" && raw.from.length <= 32 && text ? { t: "chat", from: sanitizeName(raw.from), text } : null;
    }
    default:
      return null;
  }
}
