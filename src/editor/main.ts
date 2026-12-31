import * as THREE from "three";
import { raycast } from "../player/raycast";
import { createAtlas } from "../render/atlas";
import { ChunkRenderer } from "../render/chunkRenderer";
import { MeshPool } from "../render/meshPool";
import { createMeshWorker } from "../render/meshWorkerFactory";
import { createRenderer } from "../render/renderer";
import { slotIcon } from "../ui/hotbarIcon";
import { AIR, type BlockDef, createDefaultRegistry, FLUID_LEVELS } from "../world/blocks";
import { createTerrain, type TerrainSpec } from "../world/terrain";
import { inMap, MAP_HALF, MAP_MAX_Y, MAP_MIN_Y, type MapNote, type Vec3 } from "../world/testMap";
import { TEST_GROUND } from "../world/testWorld";
import { World } from "../world/world";
import { type Box, boxOf, type Clip, type Face, faceHit, MapModel, rotateClip, sizeOf, volumeOf } from "./model";
import { MapSync } from "./sync";
import { BoxMark, ClipGhost, FaceMark, Handles, OrbitCamera } from "./view";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// --- Monde : le terrain de test du jeu, sur lequel la carte est posée comme des modifications ordinaires ---
const registry = createDefaultRegistry();
const terrain: TerrainSpec = { seed: 1, profile: { kind: "test", faceChunks: 32 }, ores: [] };
const { generate, topology } = createTerrain(terrain, registry);
const world = new World(registry, generate);
world.topology = topology;
world.ghostClock = () => Infinity; // pas de filet d'eau résiduel quand on retire de l'eau
const center = topology.half;
const origin: Vec3 = [center, 0, center];
const model = new MapModel(world, center, center);

const view = createRenderer(document.body);
view.setTimeOfDay(0.42);
view.scene.fog = null;
const canvas = view.renderer.domElement;
const atlas = createAtlas(registry);
let pool: MeshPool | undefined;
try {
  pool = new MeshPool(createMeshWorker, { terrain, registry: registry.exportOps() }, 2);
} catch (e) {
  console.warn("[éditeur] Workers de maillage indisponibles :", e);
}
const chunks = new ChunkRenderer(view.scene, world, { viewDistance: 8, meshBudget: 32, meshBudgetMs: 10, atlas: atlas.texture, ...(pool ? { pool } : {}) });
const orbit = new OrbitCamera(view.camera);
const goHome = () => {
  orbit.target.set(center + 0.5, TEST_GROUND + 1, center + 0.5);
  orbit.distance = 38;
};
goHome();

// --- État de l'éditeur ---
type Drag =
  | { kind: "build" | "select"; start: Vec3; axis: 0 | 1 | 2; end: Vec3; depth: number; moved: boolean }
  | { kind: "handle"; face: Face; box: Box; grab: THREE.Vector3; facing: boolean; moved: boolean }
  | { kind: "turn" | "pan"; moved: boolean };

let block = registry.require("base:stone"); // AIR = gomme
let selection: Box | null = null;
let clip: Clip | null = null;
let pasting = false;
let lift = 0;
let drag: Drag | null = null;
let downAt = { x: 0, y: 0 };
const mouse = { x: 0, y: 0, inside: false };
const keys = new Set<string>();

const ghost = new BoxMark(view.scene, 0.4);
const picked = new BoxMark(view.scene, 0.12, 0xffd54a);
const handles = new Handles(view.scene);
const faceMark = new FaceMark(view.scene);
const clipGhost = new ClipGhost(view.scene, registry);

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(text: string): void {
  $("toast").textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").textContent = ""), 4000);
}

const sync = new MapSync(
  model,
  (text, bad) => {
    $("status").textContent = text;
    $("status").classList.toggle("bad", bad);
    if (text === "Enregistré") showChanges();
  },
  (changed, first) => {
    if (!first) toast(changed > 0 ? `Claude ou le fichier : ${changed} bloc(s) changé(s). Ctrl+Z pour annuler.` : "Notes mises à jour");
    renderNotes();
  },
);

const plural = (n: number) => `${n.toLocaleString("fr")} bloc${n > 1 ? "s" : ""}`;

/** Écart entre le brouillon et la carte officielle, sur le bouton de validation. */
function showChanges(): void {
  const n = model.countChanges(sync.official);
  $("validate-open").textContent = n > 0 ? `Valider ${plural(n)}…` : "Rien à valider";
  $<HTMLButtonElement>("validate-open").disabled = n === 0;
}

const dialog = $<HTMLDialogElement>("validate");
$("validate-open").addEventListener("click", () => {
  const inZone = selection ? model.countChanges(sync.official, selection) : 0;
  $("validate-all").textContent = `Tout valider (${plural(model.countChanges(sync.official))})`;
  $("validate-zone").textContent = `Valider seulement la sélection (${plural(inZone)})`;
  $("validate-zone").hidden = inZone === 0;
  keys.clear();
  dialog.showModal();
});
dialog.addEventListener("close", () => {
  const choice = dialog.returnValue;
  dialog.returnValue = "";
  $("validate-open").blur();
  if (choice !== "all" && choice !== "zone") return;
  sync.validate(choice === "zone" ? selection : null).then(
    () => {
      showChanges();
      toast("Validé : la carte de test officielle est à jour sur ce PC.");
    },
    (e) => toast(`Non validé : ${e instanceof Error ? e.message : String(e)}`),
  );
});

/** Exécute une action sur la carte, l'annonce si elle échoue, puis lance l'enregistrement. */
function act(fn: () => void): void {
  try {
    fn();
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e));
  }
  sync.touch();
}

// --- Visée ---
const caster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
const stops = (def: BlockDef) => def.solid || def.fluid !== undefined;

function aim(): THREE.Ray {
  pointer.set((mouse.x / window.innerWidth) * 2 - 1, 1 - (mouse.y / window.innerHeight) * 2);
  caster.setFromCamera(pointer, view.camera);
  return caster.ray;
}

interface Hover {
  cell: Vec3;
  normal: Vec3;
  axis: 0 | 1 | 2;
  point: THREE.Vector3;
}

/** Bloc sous la souris. Caméra sous terre : on traverse d'abord la roche qui l'entoure. */
function pick(): Hover | null {
  const { origin: o, direction: d } = aim();
  const start = o.clone();
  for (let i = 0; i < 400; i++) {
    const def = registry.get(world.getBlock(Math.floor(start.x), Math.floor(start.y), Math.floor(start.z)));
    if (def.barrier || !stops(def)) break;
    start.addScaledVector(d, 0.5);
  }
  const hit = raycast(world, start.x, start.y, start.z, d.x, d.y, d.z, 300, stops);
  if (!hit || (hit.nx === 0 && hit.ny === 0 && hit.nz === 0)) return null;
  return {
    cell: [hit.x - center, hit.y, hit.z - center],
    normal: [hit.nx, hit.ny, hit.nz],
    axis: hit.nx !== 0 ? 0 : hit.ny !== 0 ? 1 : 2,
    point: start.addScaledVector(d, hit.distance),
  };
}

/** Cellule désignée : celle devant la face visée (poser), ou le bloc lui-même (gomme, sélection), décalée de `lift` le long de la face. */
function cursorCell(h: Hover, onBlock: boolean): Vec3 {
  const k = (onBlock ? 0 : 1) + lift;
  return [h.cell[0] + h.normal[0] * k, h.cell[1] + h.normal[1] * k, h.cell[2] + h.normal[2] * k];
}

const clampCell = (c: Vec3): Vec3 => [Math.max(-MAP_HALF, Math.min(MAP_HALF, c[0])), Math.max(MAP_MIN_Y, Math.min(MAP_MAX_Y, c[1])), Math.max(-MAP_HALF, Math.min(MAP_HALF, c[2]))];

/** Étend le volume tiré : la souris parcourt le plan de la face de départ, `depth` (molette) donne le troisième axe. */
function stretch(d: Extract<Drag, { kind: "build" | "select" }>): void {
  const ray = aim();
  const plane = new THREE.Plane(new THREE.Vector3().setComponent(d.axis, 1), -(d.start[d.axis] + 0.5 + origin[d.axis]));
  const p = ray.intersectPlane(plane, new THREE.Vector3());
  if (!p) return;
  for (const i of [0, 1, 2] as const) if (i !== d.axis) d.end[i] = Math.max(d.start[i] - 127, Math.min(d.start[i] + 127, Math.floor(p.getComponent(i)) - origin[i]));
}
const dragBox = (d: Extract<Drag, { kind: "build" | "select" }>): Box => {
  const end: Vec3 = [...d.end];
  end[d.axis] = d.start[d.axis] + d.depth;
  return boxOf(clampCell(d.start), clampCell(end));
};

/**
 * Face de la sélection à tirer : un cône d'abord, sinon la face visée si aucun bloc ne la cache. Maj laisse passer les faces, pour
 * commencer une autre sélection par-dessus. Ctrl prend la face opposée à celle visée (viser le dessus fait bouger le dessous).
 */
function pickFace(shift: boolean, opposite: boolean): { face: Face; point: THREE.Vector3 } | null {
  const aimed = aimedFace(shift);
  if (!aimed || !opposite) return aimed;
  return { face: { axis: aimed.face.axis, sign: aimed.face.sign > 0 ? -1 : 1 }, point: aimed.point };
}

function aimedFace(shift: boolean): { face: Face; point: THREE.Vector3 } | null {
  if (!selection || pasting) return null;
  const ray = aim();
  const cone = handles.pick(caster);
  if (cone || shift) return cone;
  const { origin: o, direction: d } = ray;
  const hit = faceHit(selection, [o.x - origin[0], o.y - origin[1], o.z - origin[2]], [d.x, d.y, d.z]);
  if (!hit) return null;
  const point = o.clone().addScaledVector(d, hit.distance);
  const blocked = pick();
  if (blocked && blocked.point.distanceTo(o) < hit.distance - 0.1) return null; // la face peut être collée à un bloc
  return { face: { axis: hit.axis, sign: hit.sign }, point };
}

/** Déplace la face saisie : elle suit la souris le long de son axe, à partir du point où on l'a prise. */
function pullHandle(d: Extract<Drag, { kind: "handle" }>): void {
  const { axis, sign } = d.face;
  const ray = aim();
  const u = new THREE.Vector3().setComponent(axis, 1);
  let shift: number;
  if (d.facing) {
    // Face vue presque de front : son axe pointe vers nous, la souris ne peut pas le suivre. Vers le haut : agrandir.
    const perPixel = (2 * d.grab.distanceTo(view.camera.position) * Math.tan((view.camera.fov * Math.PI) / 360)) / window.innerHeight;
    shift = (downAt.y - mouse.y) * perPixel * sign;
  } else {
    const w = d.grab.clone().sub(ray.origin);
    const b = u.dot(ray.direction);
    const den = 1 - b * b;
    if (den < 1e-3) return;
    shift = (b * ray.direction.dot(w) - u.dot(w)) / den;
  }
  const box: Box = { from: [...d.box.from], to: [...d.box.to] };
  if (sign > 0) box.to[axis] = Math.max(box.from[axis], box.to[axis] + Math.round(shift));
  else box.from[axis] = Math.min(box.to[axis], box.from[axis] + Math.round(shift));
  select({ from: clampCell(box.from), to: clampCell(box.to) });
}

/** Coin minimal du collage : l'objet copié est centré sur le curseur, posé sur la cellule visée. */
const pasteAt = (c: Clip, cell: Vec3): Vec3 => [cell[0] - Math.floor(c.size[0] / 2), cell[1], cell[2] - Math.floor(c.size[2] / 2)];

// --- Sélection et actions ---
const fields = [...document.querySelectorAll<HTMLInputElement>("#coords input")];

function select(box: Box | null): void {
  selection = box;
  $("actions").hidden = box === null;
  $("hint").hidden = box !== null;
  const size = box ? sizeOf(box) : null;
  for (const f of fields) {
    const axis = Number(f.dataset.axis) as 0 | 1 | 2;
    if (document.activeElement !== f) f.value = !box || !size ? "" : String(f.dataset.kind === "size" ? size[axis] : box.from[axis]);
  }
  tellClaude();
}

function tellClaude(): void {
  sync.tell({ selection, bloc: registry.get(block).name, centreVue: [Math.floor(orbit.target.x) - center, Math.floor(orbit.target.y), Math.floor(orbit.target.z) - center] });
}

/** Champs de position : écrire une valeur crée ou modifie la sélection. */
function readFields(): void {
  const value = (kind: string, axis: number, fallback: number) => {
    const v = fields.find((f) => f.dataset.kind === kind && f.dataset.axis === String(axis))!.valueAsNumber;
    return Number.isFinite(v) ? Math.round(v) : fallback;
  };
  const from = clampCell([value("from", 0, 0), value("from", 1, TEST_GROUND + 1), value("from", 2, 0)]);
  const to = clampCell([0, 1, 2].map((i) => from[i]! + Math.max(1, value("size", i, 1)) - 1) as Vec3);
  select({ from, to });
}
for (const f of fields) f.addEventListener("input", readFields);
for (const f of fields) f.addEventListener("blur", () => select(selection));

function setPasting(on: boolean): void {
  pasting = on && clip !== null;
  clipGhost.set(pasting ? clip : null);
}

function run(action: string): void {
  if (action === "note") return openNote();
  const box = selection;
  if (!box) return;
  act(() => {
    if (action === "fill") model.fill(box, block);
    else if (action === "clear") model.fill(box, AIR);
    else if (action === "walls") model.walls(box, block);
    else if (action === "replace") model.replace(box, block);
    else if (action === "copy" || action === "cut") {
      const copied = model.copy(box);
      if (copied.cells.length === 0) return toast("Rien à copier : la zone est vide");
      clip = copied;
      if (action === "cut") model.fill(box, AIR);
      select(null);
      setPasting(true);
      toast("Cliquez pour coller. R : tourner. Échap : arrêter.");
    }
  });
}
$("actions").addEventListener("click", (e) => {
  const button = (e.target as HTMLElement).closest("button");
  if (!button) return;
  button.blur();
  run(button.dataset.action ?? "");
});

/** Déplace le contenu de la sélection, les flèches étant relatives à la vue. */
function nudge(right: number, up: number, forward: number): void {
  if (!selection) return;
  const box = selection;
  const q = Math.round(orbit.yaw / (Math.PI / 2));
  const s = Math.round(Math.sin(q * (Math.PI / 2)));
  const c = Math.round(Math.cos(q * (Math.PI / 2)));
  act(() => {
    const next = model.move(box, [right * c - forward * s, up, -right * s - forward * c]);
    if (next) select(next);
    else toast("Bord de la carte");
  });
}

const undo = () => act(() => void (model.undo() ? renderNotes() : toast("Rien à annuler")));
const redo = () => act(() => void (model.redo() ? renderNotes() : toast("Rien à rétablir")));
for (const [id, fn] of [["undo", undo], ["redo", redo], ["home", goHome], ["help-toggle", toggleHelp]] as const)
  $(id).addEventListener("click", () => {
    $(id).blur();
    fn();
  });

function toggleHelp(): void {
  const help = $("help");
  help.hidden = !help.hidden;
  $("help-toggle").setAttribute("aria-expanded", String(!help.hidden));
}

// --- Palette : tous les blocs posables ---
const LABELS: Record<string, string> = {
  "base:air": "Gomme", "base:grass": "Herbe", "base:dirt": "Terre", "base:stone": "Pierre", "base:sand": "Sable", "base:wood": "Bois", "base:snow": "Neige", "base:obsidian": "Obsidienne", "base:cobblestone": "Pierre taillée", "base:canal": "Canal",
  "base:water_source": "Source", "base:water_16": "Eau (1 bloc)", "base:lava_source": "Lave infinie", "base:lava_16": "Lave (1 bloc)",
};
const palette: number[] = [AIR];
for (let id = 1; id < registry.size; id++) {
  const def = registry.get(id);
  if (!def.unbreakable && (!def.fluid || def.fluid.level === FLUID_LEVELS)) palette.push(id);
}
const swatches = new Map<number, HTMLButtonElement>();
function choose(id: number): void {
  if (!swatches.has(id)) return;
  block = id;
  for (const [i, b] of swatches) b.setAttribute("aria-checked", String(i === id));
  tellClaude();
}
function buildPalette(): void {
  palette.forEach((id, i) => {
    const def = registry.get(id);
    const b = document.createElement("button");
    b.setAttribute("role", "radio");
    b.title = def.name;
    const icon = document.createElement("i");
    if (id === AIR) icon.className = "erase";
    else {
      const css = slotIcon(def, registry.tilesOf(id), atlas.tileUrl);
      for (const [background, height] of [[css.top, "30%"], [css.side, "70%"]] as const) {
        const s = document.createElement("s");
        s.style.background = background;
        s.style.height = height;
        icon.append(s);
      }
    }
    b.append(icon, LABELS[def.name] ?? def.name);
    if (i < 10) {
      const k = document.createElement("kbd");
      k.textContent = String(i);
      b.append(k);
    }
    b.addEventListener("click", () => {
      b.blur();
      choose(id);
    });
    swatches.set(id, b);
    $("palette").append(b);
  });
}

// --- Notes : le dialogue posé sur la carte ---
let editing: MapNote | null = null;
const labels = new Map<string, HTMLButtonElement>();

function openNote(existing?: MapNote): void {
  if (existing) editing = { ...existing };
  else {
    const h = selection ? null : pick();
    const at = h && cursorCell(h, true);
    const box = selection ?? (at && inMap(...at) ? { from: at, to: at } : null);
    if (!box) return toast("Visez un endroit de la carte pour y mettre une note");
    editing = { id: `n${Date.now().toString(36)}`, from: [...box.from], to: [...box.to], text: "" };
  }
  $("note-where").textContent = `en ${editing.from.join(", ")}`;
  $("note-delete").hidden = !existing;
  $("note-form").hidden = false;
  keys.clear();
  const text = $<HTMLTextAreaElement>("note-text");
  text.value = editing.text;
  text.focus();
}
function closeNote(): void {
  editing = null;
  $("note-form").hidden = true;
  $("note-text").blur();
}
function keepNote(): void {
  const text = $<HTMLTextAreaElement>("note-text").value.trim();
  if (editing && text && text !== editing.text) {
    const { reply: _old, ...rest } = editing; // question changée : l'ancienne réponse ne vaut plus
    act(() => model.setNote({ ...rest, text }));
  }
  closeNote();
  renderNotes();
}
$("note-form").addEventListener("submit", (e) => {
  e.preventDefault();
  keepNote();
});
$("note-cancel").addEventListener("click", closeNote);
$("note-delete").addEventListener("click", () => {
  const id = editing?.id;
  if (id) act(() => model.removeNote(id));
  closeNote();
  renderNotes();
});
$("note-text").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    keepNote();
  } else if (e.key === "Escape") closeNote();
});

/** Textes insérés par textContent : le fichier de carte est une donnée comme une autre. */
function renderNotes(): void {
  $("notes").hidden = model.notes.length === 0;
  labels.clear();
  $("labels").replaceChildren();
  $("note-list").replaceChildren(
    ...model.notes.map((n) => {
      const li = document.createElement("li");
      const go = document.createElement("button");
      go.textContent = n.text;
      if (n.reply) {
        const reply = document.createElement("span");
        reply.className = "reply";
        reply.textContent = `Claude : ${n.reply}`;
        go.append(reply);
      }
      go.addEventListener("click", () => {
        go.blur();
        select({ from: [...n.from], to: [...n.to] });
        orbit.target.set((n.from[0] + n.to[0] + 1) / 2 + center, n.to[1] + 1, (n.from[2] + n.to[2] + 1) / 2 + center);
      });
      li.append(go);
      const label = document.createElement("button");
      label.textContent = n.text;
      label.title = "Modifier la note";
      label.classList.toggle("answered", n.reply !== undefined);
      label.addEventListener("click", () => openNote(n));
      labels.set(n.id, label);
      $("labels").append(label);
      return li;
    }),
  );
}

// --- Souris ---
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener("pointerdown", (e) => {
  if (drag) return;
  e.preventDefault(); // bouton du milieu : pas de défilement automatique
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  if (editing) keepNote();
  canvas.setPointerCapture(e.pointerId);
  mouse.x = downAt.x = e.clientX;
  mouse.y = downAt.y = e.clientY;
  mouse.inside = true;
  if (e.button === 2) drag = { kind: "turn", moved: false };
  else if (e.button === 1) drag = { kind: "pan", moved: false };
  else if (e.button === 0) {
    const grabbed = pickFace(e.shiftKey, e.ctrlKey);
    if (grabbed && selection) {
      const facing = Math.abs(aim().direction.getComponent(grabbed.face.axis)) > 0.97;
      drag = { kind: "handle", face: grabbed.face, box: selection, grab: grabbed.point, facing, moved: false };
      return;
    }
    const h = pick();
    if (!h) return;
    if (pasting && clip) {
      const at = pasteAt(clip, cursorCell(h, false));
      const copied = clip;
      act(() => void model.paste(copied, at));
      return;
    }
    const kind = e.shiftKey ? "select" : "build";
    const start = cursorCell(h, kind === "select" || block === AIR);
    if (inMap(...start)) drag = { kind, start, axis: h.axis, end: [...start], depth: 0, moved: false };
  }
});
canvas.addEventListener("pointermove", (e) => {
  const dx = e.clientX - mouse.x;
  const dy = e.clientY - mouse.y;
  mouse.x = e.clientX;
  mouse.y = e.clientY;
  mouse.inside = true;
  // Touche enfoncée ou relâchée pendant que la page n'avait pas le clavier : la souris donne l'état réel.
  hold("shift", e.shiftKey);
  hold("ctrl", e.ctrlKey);
  if (!drag) return;
  if (!drag.moved && Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) < 5) return; // un clic tremble toujours un peu
  drag.moved = true;
  if (drag.kind === "handle") pullHandle(drag);
  else if (drag.kind === "build" || drag.kind === "select") stretch(drag);
  else if (drag.kind === "turn") orbit.turn(dx, dy);
  else orbit.pan(dx, dy);
});
canvas.addEventListener("pointerup", () => {
  const d = drag;
  drag = null;
  if (!d) return;
  if (d.kind === "build") act(() => void model.fill(dragBox(d), block));
  else if (d.kind === "select") select(dragBox(d));
  else if (d.kind === "turn" && !d.moved) {
    const h = pick();
    if (h && inMap(...h.cell)) act(() => void model.fill({ from: h.cell, to: h.cell }, AIR));
  } else if (d.kind === "pan" && !d.moved) eyedrop();
});
canvas.addEventListener("pointercancel", () => (drag = null));
canvas.addEventListener("pointerleave", () => (mouse.inside = false));
canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const delta = e.deltaY || e.deltaX; // Maj transforme la molette en défilement horizontal
    if (delta === 0) return;
    const up = delta < 0 ? 1 : -1;
    if (drag?.kind === "build" || drag?.kind === "select") {
      const at = drag.start[drag.axis] + drag.depth + up;
      if (Math.abs(drag.depth + up) <= 127 && inMap(...(drag.axis === 1 ? [0, at, 0] : [at, 0, 0]) as Vec3)) drag.depth += up;
    } else if (e.shiftKey) lift = Math.max(-64, Math.min(64, lift + up));
    else orbit.zoom(Math.exp(Math.max(-100, Math.min(100, delta)) * 0.0015), pick()?.point ?? null);
  },
  { passive: false },
);

function eyedrop(): void {
  const h = pick();
  if (!h) return;
  const def = registry.get(model.get(...h.cell));
  choose(def.fluid ? registry.fluidBlock(def.fluid.fluid, def.fluid.source ? "source" : FLUID_LEVELS) : model.get(...h.cell));
}

function dropAll(): void {
  drag = null;
  lift = 0;
  if (pasting) setPasting(false);
  else select(null);
}

// --- Clavier : touches physiques pour bouger (ZQSD ou WASD), lettres pour le reste ---
const MOVES: Record<string, Vec3> = { KeyW: [0, 0, 1], KeyS: [0, 0, -1], KeyA: [-1, 0, 0], KeyD: [1, 0, 0], KeyQ: [0, -1, 0], KeyE: [0, 1, 0] };
const NUDGES: Record<string, Vec3> = { ArrowUp: [0, 0, 1], ArrowDown: [0, 0, -1], ArrowLeft: [-1, 0, 0], ArrowRight: [1, 0, 0], PageUp: [0, 1, 0], PageDown: [0, -1, 0] };
const ARROW_MOVES: Record<string, string> = { ArrowUp: "KeyW", ArrowDown: "KeyS", ArrowLeft: "KeyA", ArrowRight: "KeyD", PageUp: "KeyE", PageDown: "KeyQ" };

window.addEventListener("keydown", (e) => {
  const target = e.target as HTMLElement;
  if (target.tagName === "TEXTAREA" || dialog.open) return;
  if (target.tagName === "INPUT") {
    if (e.key === "Enter") run("fill");
    else if (e.key === "Escape") target.blur();
    return;
  }
  const key = e.key.toLowerCase();
  if (e.ctrlKey || e.metaKey) {
    if (key === "z") e.shiftKey ? redo() : undo();
    else if (key === "y") redo();
    else if (key === "c") run("copy");
    else if (key === "x") run("cut");
    else if (key === "v") {
      setPasting(true);
      if (!pasting) toast("Rien à coller : sélectionnez une zone (Maj + glisser), puis Ctrl+C");
    } else return;
    e.preventDefault();
    return;
  }
  if (target.tagName === "BUTTON" && (e.key === "Enter" || e.key === " ")) return;
  if (NUDGES[e.code]) {
    e.preventDefault();
    if (selection) nudge(...NUDGES[e.code]!);
    else keys.add(ARROW_MOVES[e.code]!);
    return;
  }
  if (MOVES[e.code]) return void keys.add(e.code);
  const digit = /^(?:Digit|Numpad)(\d)$/.exec(e.code);
  if (digit) return choose(palette[Number(digit[1])] ?? block);
  if (e.repeat) return;
  if (key === "enter") run("fill");
  else if (key === "delete" || key === "backspace") run("clear");
  else if (key === "m") run("walls");
  else if (key === "t") run("replace");
  else if (key === "n") {
    e.preventDefault(); // sinon la lettre s'écrit dans la note
    openNote();
  } else if (key === "r" && pasting && clip) {
    clip = rotateClip(clip);
    setPasting(true);
  } else if (key === "f") {
    const h = pick();
    if (h) orbit.target.copy(h.point);
  } else if (key === "i") eyedrop();
  else if (key === "h") toggleHelp();
  else if (key === "home") goHome();
  else if (key === "escape") dropAll();
});
window.addEventListener("keyup", (e) => {
  keys.delete(e.code);
  if (ARROW_MOVES[e.code]) keys.delete(ARROW_MOVES[e.code]!);
});
window.addEventListener("blur", () => keys.clear());
window.addEventListener("beforeunload", (e) => {
  if (sync.pending) e.preventDefault();
});

// --- Boucle ---
const xyz = (c: Vec3) => `X ${c[0]}  Y ${c[1]}  Z ${c[2]}`;

function drawCursor(): void {
  let box: Box | null = null;
  let tip = "";
  let pasteCell: Vec3 | null = null;
  const erasing = block === AIR;
  let selecting = keys.has("shift");
  const face = drag?.kind === "handle" ? drag.face : !drag && mouse.inside ? (pickFace(selecting, keys.has("ctrl"))?.face ?? null) : null;
  if (drag?.kind === "build" || drag?.kind === "select") {
    box = dragBox(drag);
    selecting = drag.kind === "select";
    tip = `${sizeOf(box).join(" × ")}  (${volumeOf(box).toLocaleString("fr")})\n${xyz(box.from)}`;
  } else if (drag?.kind === "handle" && selection) tip = sizeOf(selection).join(" × ");
  else if (face && selection) tip = `tirer la face${keys.has("ctrl") ? " opposée" : ""}\n${sizeOf(selection).join(" × ")}`;
  else if (!drag && mouse.inside) {
    const h = pick();
    if (h && pasting && clip) {
      pasteCell = pasteAt(clip, cursorCell(h, false));
      box = { from: pasteCell, to: [pasteCell[0] + clip.size[0] - 1, pasteCell[1] + clip.size[1] - 1, pasteCell[2] + clip.size[2] - 1] };
      tip = xyz(pasteCell);
    } else if (h) {
      const c = cursorCell(h, erasing || selecting);
      if (inMap(...c)) {
        box = { from: c, to: c };
        tip = xyz(c) + (lift !== 0 ? `\ndécalé de ${lift}` : "");
      }
    }
  }
  const color = selecting ? 0xffd54a : erasing ? 0xff5a4a : registry.get(block).top;
  ghost.show(box, origin, pasteCell ? 0xffffff : color, selecting ? 0xffd54a : erasing ? 0xff5a4a : 0xffffff);
  clipGhost.show(pasteCell, origin);
  picked.show(selection, origin);
  faceMark.show(selection, face, origin);
  canvas.style.cursor = face ? "grab" : "";
  handles.show(pasting ? null : selection, origin, view.camera);
  const el = $("tip");
  if (el.textContent !== tip) el.textContent = tip;
  el.style.transform = `translate(${Math.min(mouse.x + 18, window.innerWidth - 190)}px, ${mouse.y + 18}px)`;
}

const projected = new THREE.Vector3();
function placeLabels(): void {
  for (const n of model.notes) {
    const el = labels.get(n.id);
    if (!el) continue;
    projected.set((n.from[0] + n.to[0] + 1) / 2 + center, n.to[1] + 1.4, (n.from[2] + n.to[2] + 1) / 2 + center).project(view.camera);
    const seen = projected.z < 1 && Math.abs(projected.x) < 1.1 && Math.abs(projected.y) < 1.1;
    el.style.visibility = seen ? "visible" : "hidden";
    if (seen) el.style.transform = `translate(${((projected.x + 1) / 2) * window.innerWidth}px, ${((1 - projected.y) / 2) * window.innerHeight}px) translate(-50%, -100%)`;
  }
}

function hold(key: "shift" | "ctrl", on: boolean): void {
  if (on) keys.add(key);
  else keys.delete(key);
}
for (const type of ["keydown", "keyup"] as const)
  window.addEventListener(type, (e) => {
    if (e.key === "Shift") hold("shift", type === "keydown");
    else if (e.key === "Control") hold("ctrl", type === "keydown");
  });

let last = performance.now();
function frame(now: number): void {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  const speed = dt * (10 + orbit.distance * 0.7);
  for (const k of keys) {
    const m = MOVES[k];
    if (m) orbit.walk(m[0] * speed, m[1] * speed, m[2] * speed);
  }
  const limit = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
  orbit.target.set(limit(orbit.target.x, 0, 2 * center), limit(orbit.target.y, MAP_MIN_Y, MAP_MAX_Y), limit(orbit.target.z, 0, 2 * center));
  orbit.place();
  drawCursor();
  placeLabels();
  chunks.update(orbit.target.x, orbit.target.y, orbit.target.z);
  view.render();
  requestAnimationFrame(frame);
}

const missing = await atlas.ready;
if (missing.length > 0) console.warn("[éditeur] images illisibles :", missing.join(", "));
buildPalette();
choose(block);
select(null);
$("hint").textContent = "Écrivez une position, puis Entrée pour poser. Ou Maj + glisser pour choisir une zone.";
import.meta.hot?.on("agaf:carte", () => void sync.run());
await sync.run();
requestAnimationFrame(frame);
