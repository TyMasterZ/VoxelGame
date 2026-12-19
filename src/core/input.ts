import { MouseFilter } from "./mouseFilter";
import type { MoveInput } from "../player/controller";

/**
 * Entrées clavier/souris avec pointer lock. Utilise `event.code` (positions physiques :
 * Z/Q/S/D sur AZERTY correspondent à W/A/S/D sur QWERTY).
 */
export class Input {
  private keys = new Set<string>();
  private lookX = 0;
  private lookY = 0;
  private wheel = 0;
  private clicks: ("break" | "place")[] = [];
  private slotKey: number | null = null;
  private lockListeners: ((locked: boolean) => void)[] = [];
  private chatFn: ((prefill: string) => void) | null = null;
  private inventoryFn: (() => void) | null = null;

  constructor(private target: HTMLElement) {
    window.addEventListener("keydown", (e) => {
      if (isTyping(e.target)) return;
      if (e.repeat) return;
      if (this.locked && this.chatFn && (e.code === "Enter" || e.code === "KeyT" || e.key === "/")) {
        e.preventDefault();
        this.chatFn(e.key === "/" ? "/" : "");
        return;
      }
      if (this.locked && this.inventoryFn && e.code === "KeyE") {
        e.preventDefault();
        this.inventoryFn();
        return;
      }
      this.keys.add(e.code);
      const m = /^Digit([1-9])$/.exec(e.code);
      if (m && this.locked) this.slotKey = Number(m[1]) - 1;
    });
    window.addEventListener("keyup", (e) => {
      if (!isTyping(e.target)) this.keys.delete(e.code);
    });
    window.addEventListener("blur", () => this.keys.clear());

    document.addEventListener("mousemove", (e) => {
      if (!this.locked) return;
      this.mouseEvents++;
      const accepted = this.mouseFilter.filter(e.movementX, e.movementY, performance.now());
      if (!accepted) {
        if (this.suspicious.length < 12) this.suspicious.push({ dx: e.movementX, dy: e.movementY, prevDx: this.lastEventX, gapMs: 0, rejected: true });
        return;
      }
      // Diagnostic : valeurs brutes suspectes (grand saut, ou inversion brusque du sens de déplacement).
      const now = performance.now();
      const jump = Math.abs(e.movementX) > 60 || Math.abs(e.movementY) > 60;
      const flip = Math.abs(e.movementX) > 12 && Math.abs(this.lastEventX) > 12 && Math.sign(e.movementX) !== Math.sign(this.lastEventX);
      if ((jump || flip) && this.suspicious.length < 12) {
        this.suspicious.push({ dx: e.movementX, dy: e.movementY, prevDx: this.lastEventX, gapMs: +(now - this.lastEventAt).toFixed(1) });
      }
      this.lastEventX = e.movementX;
      this.lastEventAt = now;
      this.lookX += accepted.dx;
      this.lookY += accepted.dy;
    });
    target.addEventListener("mousedown", (e) => {
      if (!this.locked) {
        target.requestPointerLock()?.catch?.(() => {}); // peut être refusé (ex. reclic juste après Échap)
        return;
      }
      if (e.button === 0) this.clicks.push("break");
      else if (e.button === 2) this.clicks.push("place");
    });
    target.addEventListener("contextmenu", (e) => e.preventDefault());
    target.addEventListener(
      "wheel",
      (e) => {
        if (this.locked) this.wheel += Math.sign(e.deltaY);
      },
      { passive: true },
    );
    document.addEventListener("pointerlockchange", () => {
      this.mouseFilter.reset();
      if (!this.locked) this.keys.clear();
      for (const fn of this.lockListeners) fn(this.locked);
    });
  }

  /** Appelé quand le joueur ouvre le chat (Entrée, T ou /). */
  onChatKey(fn: (prefill: string) => void): void {
    this.chatFn = fn;
  }

  /** Appelé quand le joueur appuie sur E (ouvrir l'inventaire) : la souris est alors libérée. */
  onInventoryKey(fn: () => void): void {
    this.inventoryFn = fn;
  }

  /** Redemande la capture de la souris (après le chat). */
  relock(): void {
    this.target.requestPointerLock()?.catch?.(() => {});
  }

  get locked(): boolean {
    return document.pointerLockElement === this.target;
  }

  onLockChange(fn: (locked: boolean) => void): void {
    this.lockListeners.push(fn);
  }

  move(): MoveInput {
    const k = this.keys;
    return {
      forward: (k.has("KeyW") || k.has("ArrowUp") ? 1 : 0) - (k.has("KeyS") || k.has("ArrowDown") ? 1 : 0),
      strafe: (k.has("KeyD") || k.has("ArrowRight") ? 1 : 0) - (k.has("KeyA") || k.has("ArrowLeft") ? 1 : 0),
      jump: k.has("Space"),
      sprint: k.has("ShiftLeft") || k.has("ShiftRight"),
    };
  }

  /** Nombre d'événements souris reçus (diagnostic de fluidité). */
  mouseEvents = 0;
  suspicious: { dx: number; dy: number; prevDx: number; gapMs: number; rejected?: boolean }[] = [];
  private mouseFilter = new MouseFilter();
  private lastEventX = 0;
  private lastEventAt = 0;

  consumeLook(): { dx: number; dy: number } {
    const r = { dx: this.lookX, dy: this.lookY };
    this.lookX = this.lookY = 0;
    return r;
  }

  consumeClicks(): ("break" | "place")[] {
    const c = this.clicks;
    this.clicks = [];
    return c;
  }

  consumeWheel(): number {
    const w = this.wheel;
    this.wheel = 0;
    return w;
  }

  consumeSlotKey(): number | null {
    const s = this.slotKey;
    this.slotKey = null;
    return s;
  }
}

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA");
}
