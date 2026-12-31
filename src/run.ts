import { applyTestKit } from "./testKit";
import * as THREE from "three";
import { frameOf } from "./world/frames";
import type { Game } from "./game";
import { Input } from "./core/input";
import { startLoop } from "./core/loop";
import type { ActiveMods } from "./modding/manager";
import type { AutoSaver } from "./save/save";
import { ModRuntime } from "./modding/runtime";
import { bindModEvents, createModServices } from "./modding/services";
import type { Session } from "./net/session";
import type { Atlas } from "./render/atlas";
import { Avatars } from "./render/avatars";
import { ChunkRenderer } from "./render/chunkRenderer";
import { SpringBumps } from "./render/springBumps";
import { MeshPool } from "./render/meshPool";
import { createMeshWorker } from "./render/meshWorkerFactory";
import { BUILTIN_COMMANDS, type CommandSpec, handleBuiltinCommand } from "./commands";
import { createRenderer } from "./render/renderer";
import { ChatUi } from "./ui/chat";
import { Hud } from "./ui/hud";
import { InventoryScreen } from "./ui/inventoryScreen";
import { PerfOverlay } from "./ui/perf";
import { startPerfReport } from "./ui/perfReport";
import { FLUID_LEVELS } from "./world/blocks";
import { FluidEngine } from "./world/fluidEngine";
import type { Viewer } from "./world/fluids";
import type { World } from "./world/world";

const MOUSE_SENSITIVITY = 0.0022;

/** Messages système destinés au joueur hors du chat (sauvegarde…) : console d'abord, puis le chat une fois la partie lancée. */
export const gameNotice = { sink: (text: string): void => console.warn(text) };

/** Destination des journaux de mods : console, puis aussi le chat une fois la partie lancée. */
export const modLog = {
  sink: (modId: string, level: "info" | "error", text: string): void => {
    (level === "error" ? console.warn : console.log)(`[mod ${modId}] ${text}`);
  },
};

export interface RunOptions {
  world: World;
  game: Game;
  session: Session;
  seed: number;
  active: ActiveMods;
  /** Messages système à afficher au démarrage (mods écartés…). */
  notices?: string[];
  /** Code de salle affiché (hôte). */
  roomCode?: string;
  /** Atlas de textures du registre du monde. */
  atlas?: Atlas;
  /** Rayon de chargement en chunks (réglé dans le menu). */
  viewDistance?: number;
  /** Sauvegarde automatique (solo). */
  saver?: AutoSaver;
  /** Libère le réseau à la fermeture de la page. */
  cleanup?: () => void;
}

/** Démarre la boucle de jeu : entrées → simulation → réseau/mods → rendu. */
const FLUID_ALIASES: Record<string, string> = { eau: "base:water", lave: "base:lava" };

/** Donne `count` blocs pleins du fluide (alias français, nom court ou nom complet) ; renvoie son nom ou null. */
function giveFluid(world: World, game: Game, wanted: string, count: number): string | null {
  const names = world.registry.fluidNames;
  const name = FLUID_ALIASES[wanted] ?? names.find((n) => n === wanted || n.split(":")[1] === wanted);
  if (!name || !world.registry.fluidDef(name)) return null;
  game.inventory.add(world.registry.fluidBlock(name, FLUID_LEVELS), count);
  return name;
}

/**
 * Workers de génération et de maillage des chunks (2, ou 1 sur une machine à peu de cœurs). Absents (pas de Worker, monde sans
 * description du relief, échec au démarrage) : le maillage reste sur le fil principal.
 */
function startMeshWorkers(world: World): { pool: MeshPool } | null {
  if (typeof Worker === "undefined" || !world.terrain) return null;
  try {
    const size = (navigator.hardwareConcurrency ?? 2) <= 2 ? 1 : 2;
    return { pool: new MeshPool(createMeshWorker, { terrain: world.terrain, registry: world.registry.exportOps() }, size) };
  } catch (e) {
    console.warn("[rendu] Workers de maillage indisponibles :", e);
    return null;
  }
}

export function runGame({ world, game, session, seed, active, notices = [], roomCode, cleanup, viewDistance = 7, saver, atlas }: RunOptions): void {
  if (world.profile?.kind === "test") applyTestKit(game);
  const view = createRenderer(document.body);
  // Budget de chargement : 12 ms par image (assez pour un déplacement plus rapide que la course, vol compris) ; le plafond de 32 chunks
  // ne sert que de garde-fou, c'est le temps qui limite (environ 1 ms par chunk).
  const chunks = new ChunkRenderer(view.scene, world, { viewDistance, meshBudget: 32, meshBudgetMs: 12, atlas: atlas?.texture, ...(startMeshWorkers(world) ?? {}) });
  const springs = new SpringBumps(view.scene, world, chunks);
  const avatars = new Avatars(view.scene);
  // Les fluides sont simulés par l'hôte (et en solo) ; un client reçoit les changements.
  // Dev seulement : « ?trous=separes » compare les deux règles pour un trou de plus d'une case de large entre cuves.
  const holes = import.meta.env.DEV && new URLSearchParams(location.search).get("trous") === "separes" ? "separes" : "reunis";
  const fluids = session.mode === "client" ? null : new FluidEngine(world, { holes });
  const FLUID_STEP = 0.05; // 20 pas par seconde
  // Teinte de l'écran quand les yeux sont dans un fluide.
  const tint = document.createElement("div");
  tint.style.cssText = "position:fixed;inset:0;pointer-events:none;display:none;z-index:5";
  document.body.appendChild(tint);
  let tintFluid: string | null = null;
  let fluidClock = 0;
  const input = new Input(view.renderer.domElement);
  const report = import.meta.env.DEV ? startPerfReport() : undefined;
  let prev = { yaw: 0, x: 0, z: 0, at: performance.now() };
  // Régularité de la rotation (diagnostic) : mouvement souris reçu à chaque frame.
  const look = { frames: 0, moved: 0, sum: 0, sumSq: 0, events: 0 };
  const perf = new PerfOverlay(
    document.body,
    () => {
    const r = view.renderer;
      return `écran ${r.domElement.width}×${r.domElement.height} · pixelRatio ${r.getPixelRatio()} · vue ${chunks.viewDistance} chunks · F3 : masquer`;
    },
    report &&
      ((s, top) => {
        // ce que faisait le joueur pendant la fenêtre : tourne-t-il, avance-t-il, la souris est-elle capturée ?
        const p = game.player;
        const now = performance.now();
        const dt = Math.max(0.001, (now - prev.at) / 1000);
        const turn = Math.abs(p.yaw - prev.yaw) / dt;
        const speed = Math.hypot(p.x - prev.x, p.z - prev.z) / dt;
        prev = { yaw: p.yaw, x: p.x, z: p.z, at: now };
        Object.assign(look, { frames: 0, moved: 0, sum: 0, sumSq: 0 });
        const m = look.sum / Math.max(1, look.frames);
        const sd = Math.sqrt(Math.max(0, look.sumSq / Math.max(1, look.frames) - m * m));
        const suspicious = input.suspicious.splice(0);
        report({ slowDetail: slowDetail.splice(0), suspicious, lookFrames: look.frames, lookMoved: look.moved, lookMeanPx: +m.toFixed(2), lookSdPx: +sd.toFixed(2), mouseEvents: look.events - 0, fps: +s.fps.toFixed(1), worstMs: +s.worstMs.toFixed(1), slow: s.slow, top, chunksMs: +s.chunksMs.toFixed(2), renderMs: +s.renderMs.toFixed(2), calls: s.calls, triangles: s.triangles, meshes: s.meshes, turn: +turn.toFixed(2), speed: +speed.toFixed(1), locked: document.pointerLockElement !== null, hidden: document.hidden });
      }),
  );
  // Orientation de la caméra : toujours celle du regard ; quand la gravité bascule (arête d'une planète), un
  // décalage de rotation, qui s'efface en une fraction de seconde, adoucit le saut de 90°.
  const camOffset = new THREE.Quaternion();
  const camIdentity = new THREE.Quaternion();
  const camTarget = new THREE.Quaternion();
  const turnQuat = new THREE.Quaternion();
  const turnFrom = new THREE.Vector3();
  const turnTo = new THREE.Vector3();
  game.player.onGravityTurn = (from, to) => {
    const [fx, fy, fz] = frameOf(from).up;
    const [tx, ty, tz] = frameOf(to).up;
    turnQuat.setFromUnitVectors(turnFrom.set(fx, fy, fz), turnTo.set(tx, ty, tz));
    camOffset.multiply(turnQuat.invert());
  };
  const camBack = new THREE.Vector3();
  const camRight = new THREE.Vector3();
  const camTop = new THREE.Vector3();
  const camBasis = new THREE.Matrix4();
  const hud = new Hud(document.body, game, atlas?.tileUrl);
  input.onLockChange((locked) => hud.setLocked(locked));

  // Commandes proposées par Tab dans le chat : celles du jeu, puis celles des mods (sans doublon).
  const availableCommands = (): CommandSpec[] => {
    const own = new Set(BUILTIN_COMMANDS.map((c) => c.name.toLowerCase()));
    const mods = runtime.commandList().filter((c) => !own.has(c.name.toLowerCase())).map((c) => ({ name: c.name, help: c.help }));
    return [...BUILTIN_COMMANDS, ...mods];
  };

  // Discussion : l'hôte (et le solo) traite les lignes, les clients les lui transmettent.
  const chat = new ChatUi(document.body, {
    onSubmit: (text) => session.sendChat(text),
    onClose: () => {
      hud.setOverlayOpen(false);
      input.relock();
    },
  }, availableCommands);
  input.onChatKey((prefill) => {
    hud.setOverlayOpen(true);
    chat.open(prefill);
  });
  const inventory = new InventoryScreen(
    document.body,
    game,
    atlas?.tileUrl ?? (() => null),
    () => {
      hud.setOverlayOpen(false);
      input.relock();
    },
  );
  input.onInventoryKey(() => {
    hud.setOverlayOpen(true);
    inventory.open();
    document.exitPointerLock();
  });
  session.onChatMessage = (from, text) => chat.add(from, text);
  modLog.sink = (modId, level, text) => {
    (level === "error" ? console.warn : console.log)(`[mod ${modId}] ${text}`);
    if (level === "error") chat.add(`Mod ${modId}`, text, "system");
  };
  for (const n of notices) chat.add("Mods", n, "system");
  gameNotice.sink = (text) => chat.add("Jeu", text, "system");
  if (session.mode === "client" && !session.synced) {
    // Le journal de l'hôte arrive du plus proche au plus lointain : on annonce l'avancement par quarts.
    let quarter = 0;
    chat.add("Jeu", "Synchronisation du monde modifié…", "system");
    session.onSyncProgress = (done, total) => {
      const q = total > 0 ? Math.floor((done / total) * 4) : 0;
      if (q > quarter && q < 4) chat.add("Jeu", `Synchronisation du monde : ${q * 25} %`, "system");
      quarter = Math.max(quarter, q);
    };
    session.onSyncDone = (skipped) => {
      chat.add("Jeu", "Monde synchronisé.", "system");
      if (skipped > 0) chat.add("Jeu", `${skipped} modification(s) de l'hôte ignorée(s) : blocs inconnus de votre jeu (mod manquant ou différent).`, "system");
    };
    session.onEditSkipped = (name) => chat.add("Jeu", `Modification ignorée : le bloc « ${name} » est inconnu de votre jeu.`, "system");
  }

  const runtime = active.runtime ?? new ModRuntime([], modLog.sink);
  const say = session.say?.bind(session);
  if (say) {
    session.onChatRequest = (player, text) => {
      if (handleBuiltinCommand(player, text, session, say, { profile: world.profile, giveFluid: (n, count) => giveFluid(world, game, n, count), teleport: (id, x, z, yaw) => (id === session.localId ? game.teleport(x, z, yaw) : session.teleportRemote?.(id, x, z, yaw)) })) return;
      void runtime.handleChat(player, text, say);
    };
  }
  if (active.runtime) {
    runtime.attach(
      createModServices({
        game,
        session,
        say: (from, text) => say?.(from, text),
        setHud: (modId, id, text) => hud.setModLine(`${modId}/${id}`, text),
      }),
    );
    bindModEvents(runtime, game, session);
  }

  game.onEdit = (x, y, z, id) => session.onLocalEdit(x, y, z, id);

  // Contour du bloc visé.
  const outline = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(1.004, 1.004, 1.004)),
    new THREE.LineBasicMaterial({ color: 0x000000 }),
  );
  outline.visible = false;
  view.scene.add(outline);

  const copyCode = roomCode ? () => void navigator.clipboard?.writeText(roomCode).catch(() => {}) : undefined;
  const infoText = () => {
    const players = `Joueurs : ${session.remotes.size + 1}`;
    if (session.mode === "host") return `Salle : ${roomCode} (cliquer pour copier)\n${players}`;
    if (session.mode === "client") return `Connecté à la salle\n${players}`;
    return "";
  };

  let lastFrame = performance.now();
  // Diagnostic : durée des étapes de l'image précédente, jointe aux images lentes (> 25 ms) pour savoir si le temps perdu est dans notre code.
  let lastPhases = { upd: 0, svc: 0, chunks: 0, hud: 0, render: 0, clicks: 0 };
  const slowDetail: { frameMs: number; prev: typeof lastPhases }[] = [];
  startLoop((dt) => {
    const frameStart = performance.now();
    const frameMs = frameStart - lastFrame;
    lastFrame = frameStart;
    if (frameMs > 25 && slowDetail.length < 12) slowDetail.push({ frameMs: +frameMs.toFixed(1), prev: lastPhases });
    let clicksThisFrame = 0;
    const { dx, dy } = input.consumeLook();
    look.frames++;
    if (dx !== 0 || dy !== 0) look.moved++;
    look.sum += Math.abs(dx);
    look.sumSq += dx * dx;
    look.events = input.mouseEvents;
    game.player.look(-dx * MOUSE_SENSITIVITY, -dy * MOUSE_SENSITIVITY);
    const slot = input.consumeSlotKey();
    if (slot !== null) game.select(slot);
    const wheel = input.consumeWheel();
    if (wheel !== 0) game.select(game.selected + wheel);

    game.update(dt, input.move());
    for (const click of input.consumeClicks()) {
      clicksThisFrame++;
      if (click === "break") game.breakTarget();
      else game.placeTarget();
      game.updateTarget();
    }

    const tSvc = performance.now();
    session.tick(dt);
    if (fluids) {
      fluidClock += dt;
      for (let n = 0; fluidClock >= FLUID_STEP && n < 6; n++) {
        fluidClock -= FLUID_STEP;
        const p0 = game.player;
        const viewers: Viewer[] = [[p0.x, p0.y, p0.z]];
        for (const r of session.remotes.values()) viewers.push([r.target.x, r.target.y, r.target.z]);
        fluids.step(2048, viewers);
        const changes = fluids.drainChanges();
        if (changes.length > 0) session.sendBlocks?.(changes);
      }
      if (fluidClock > FLUID_STEP * 6) fluidClock = 0; // trop de retard : on ne rattrape pas
    }
    view.setTimeOfDay(session.clock.phase);
    saver?.tick(dt);
    runtime.tick(dt);
    avatars.update(session.remotes, game.player, world.topology?.period ?? 0);

    const p = game.player;
    const [ex, ey, ez] = p.eye();
    const eyeFluid = world.registry.get(world.getBlock(Math.floor(ex), Math.floor(ey), Math.floor(ez))).fluid?.fluid ?? null;
    if (eyeFluid !== tintFluid) {
      tintFluid = eyeFluid;
      const fd = eyeFluid ? world.registry.fluidDef(eyeFluid) : undefined;
      if (fd) {
        tint.style.background = `rgba(${(fd.color >> 16) & 255},${(fd.color >> 8) & 255},${fd.color & 255},${fd.hot ? 0.8 : 0.4})`;
        tint.style.display = "block";
      } else tint.style.display = "none";
    }
    view.camera.position.set(ex, ey, ez);
    const [ux, uy, uz] = p.up();
    const [lx, ly, lz] = p.lookDir();
    camBack.set(-lx, -ly, -lz);
    camRight.set(uy * camBack.z - uz * camBack.y, uz * camBack.x - ux * camBack.z, ux * camBack.y - uy * camBack.x);
    if (camRight.lengthSq() < 1e-8) camRight.set(1, 0, 0);
    camRight.normalize();
    camTop.crossVectors(camBack, camRight);
    camTarget.setFromRotationMatrix(camBasis.makeBasis(camRight, camTop, camBack));
    camOffset.slerp(camIdentity, 1 - Math.exp(-dt * 8));
    view.camera.quaternion.copy(camOffset).multiply(camTarget);

    const t = game.target;
    outline.visible = t !== null;
    if (t) outline.position.set(t.x + 0.5, t.y + 0.5, t.z + 0.5);

    const t0 = performance.now();
    chunks.update(ex, ey, ez);
    springs.update(ex, ey, ez);
    const t1 = performance.now();
    hud.setInfo(infoText(), copyCode);
    hud.update();
    inventory.update();
    const tHud = performance.now();
    view.render();
    const t2 = performance.now();
    const r1 = (n: number) => +n.toFixed(1);
    lastPhases = { upd: r1(tSvc - frameStart), svc: r1(t0 - tSvc), chunks: r1(t1 - t0), hud: r1(tHud - t1), render: r1(t2 - tHud), clicks: clicksThisFrame };
    const info = view.renderer.info.render;
    perf.frame({ frameMs, chunksMs: t1 - t0, renderMs: t2 - t1, calls: info.calls, triangles: info.triangles, meshes: chunks.loadedMeshes });
  }, (e) => {
    console.error("[boucle de jeu]", e);
    chat.add("Jeu", `Erreur dans la boucle de jeu : ${e instanceof Error ? e.message : String(e)}`, "system");
  });

  // Dernier enregistrement quand l'onglet est masqué ou fermé (au mieux : l'écriture est asynchrone).
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void saver?.flush();
  });
  window.addEventListener("pagehide", () => {
    void saver?.flush();
    chunks.stopWorkers();
    springs.dispose();
    session.dispose();
    active.dispose();
    cleanup?.();
  });

  // Hook de debug (dev uniquement) : pilotage depuis les tests navigateur.
  if (import.meta.env.DEV || import.meta.env.VITE_SIM === "true") {
    (window as unknown as { __agaf: unknown }).__agaf = { world, chunks, game, session, seed, active, chat, roomCode, saver, inventory, fluids };
  }
}
