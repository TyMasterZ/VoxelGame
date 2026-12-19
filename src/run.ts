import * as THREE from "three";
import type { Game } from "./game";
import { Input } from "./core/input";
import { startLoop } from "./core/loop";
import type { Session } from "./net/session";
import { Avatars } from "./render/avatars";
import { ChunkRenderer } from "./render/chunkRenderer";
import { createRenderer } from "./render/renderer";
import { Hud } from "./ui/hud";
import type { World } from "./world/world";

const MOUSE_SENSITIVITY = 0.0022;

export interface RunOptions {
  world: World;
  game: Game;
  session: Session;
  seed: number;
  /** Code de salle affiché (hôte). */
  roomCode?: string;
  /** Libère le réseau à la fermeture de la page. */
  cleanup?: () => void;
}

/** Démarre la boucle de jeu : entrées → simulation → réseau → rendu. */
export function runGame({ world, game, session, seed, roomCode, cleanup }: RunOptions): void {
  const view = createRenderer(document.body);
  const chunks = new ChunkRenderer(view.scene, world, { viewDistance: 7, meshBudget: 2 });
  const avatars = new Avatars(view.scene);
  const input = new Input(view.renderer.domElement);
  const hud = new Hud(document.body, game);
  input.onLockChange((locked) => hud.setLocked(locked));
  view.camera.rotation.order = "YXZ";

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
    cleanup?.();
  });

  // Hook de debug (dev uniquement) : pilotage depuis les tests navigateur.
  if (import.meta.env.DEV) (window as unknown as { __agaf: unknown }).__agaf = { world, chunks, game, session, seed };
}
