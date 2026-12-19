import * as THREE from "three";
import type { Game } from "./game";
import { Input } from "./core/input";
import { startLoop } from "./core/loop";
import type { ActiveMods } from "./modding/manager";
import { ModRuntime } from "./modding/runtime";
import { bindModEvents, createModServices } from "./modding/services";
import type { Session } from "./net/session";
import { Avatars } from "./render/avatars";
import { ChunkRenderer } from "./render/chunkRenderer";
import { createRenderer } from "./render/renderer";
import { ChatUi } from "./ui/chat";
import { Hud } from "./ui/hud";
import type { World } from "./world/world";

const MOUSE_SENSITIVITY = 0.0022;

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
  /** Libère le réseau à la fermeture de la page. */
  cleanup?: () => void;
}

/** Démarre la boucle de jeu : entrées → simulation → réseau/mods → rendu. */
export function runGame({ world, game, session, seed, active, notices = [], roomCode, cleanup }: RunOptions): void {
  const view = createRenderer(document.body);
  const chunks = new ChunkRenderer(view.scene, world, { viewDistance: 7, meshBudget: 2 });
  const avatars = new Avatars(view.scene);
  const input = new Input(view.renderer.domElement);
  const hud = new Hud(document.body, game);
  input.onLockChange((locked) => hud.setLocked(locked));
  view.camera.rotation.order = "YXZ";

  // Discussion : l'hôte (et le solo) traite les lignes, les clients les lui transmettent.
  const chat = new ChatUi(document.body, {
    onSubmit: (text) => session.sendChat(text),
    onClose: () => {
      hud.setChatOpen(false);
      input.relock();
    },
  });
  input.onChatKey((prefill) => {
    hud.setChatOpen(true);
    chat.open(prefill);
  });
  session.onChatMessage = (from, text) => chat.add(from, text);
  modLog.sink = (modId, level, text) => {
    (level === "error" ? console.warn : console.log)(`[mod ${modId}] ${text}`);
    if (level === "error") chat.add(`Mod ${modId}`, text, "system");
  };
  for (const n of notices) chat.add("Mods", n, "system");

  const runtime = active.runtime ?? new ModRuntime([], modLog.sink);
  const say = session.say?.bind(session);
  if (say) session.onChatRequest = (player, text) => void runtime.handleChat(player, text, say);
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

  startLoop((dt) => {
    const { dx, dy } = input.consumeLook();
    game.player.look(-dx * MOUSE_SENSITIVITY, -dy * MOUSE_SENSITIVITY);
    const slot = input.consumeSlotKey();
    if (slot !== null) game.select(slot);
    const wheel = input.consumeWheel();
    if (wheel !== 0) game.select(game.selected + wheel);

    game.update(dt, input.move());
    for (const click of input.consumeClicks()) {
      if (click === "break") game.breakTarget();
      else game.placeTarget();
      game.updateTarget();
    }

    session.tick(dt);
    runtime.tick(dt);
    avatars.update(session.remotes);

    const p = game.player;
    const [ex, ey, ez] = p.eye();
    view.camera.position.set(ex, ey, ez);
    view.camera.rotation.set(p.pitch, p.yaw, 0);

    const t = game.target;
    outline.visible = t !== null;
    if (t) outline.position.set(t.x + 0.5, t.y + 0.5, t.z + 0.5);

    chunks.update(ex, ez);
    hud.setInfo(infoText(), copyCode);
    hud.update();
    view.render();
  });

  window.addEventListener("pagehide", () => {
    session.dispose();
    active.dispose();
    cleanup?.();
  });

  // Hook de debug (dev uniquement) : pilotage depuis les tests navigateur.
  if (import.meta.env.DEV || import.meta.env.VITE_SIM === "true") {
    (window as unknown as { __agaf: unknown }).__agaf = { world, chunks, game, session, seed, active, chat, roomCode };
  }
}
