import type { Game } from "../game";
import { slotIcon } from "./hotbarIcon";

/** Réticule, hotbar et message « cliquer pour jouer ». */
export class Hud {
  private slots: HTMLElement[] = [];
  private prompt: HTMLElement;
  private shown = -1;
  private info: HTMLElement;
  private infoText = "";
  private modBox: HTMLElement;
  private modLines = new Map<string, HTMLElement>();
  private locked = false;
  private chatOpen = false;

  constructor(
    parent: HTMLElement,
    private game: Game,
    /** Fournit l'image d'une tuile de texture (atlas) pour les icônes de la hotbar. */
    tileUrl: (tile: number) => string | null = () => null,
  ) {
    const style = document.createElement("style");
    style.textContent = `
      .hud-cross { position: fixed; left: 50%; top: 50%; width: 18px; height: 18px; margin: -9px 0 0 -9px; pointer-events: none; }
      .hud-cross::before, .hud-cross::after { content: ""; position: absolute; background: #fff; mix-blend-mode: difference; }
      .hud-cross::before { left: 8px; top: 0; width: 2px; height: 18px; }
      .hud-cross::after { top: 8px; left: 0; height: 2px; width: 18px; }
      .hud-bar { position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%); display: flex; gap: 6px; pointer-events: none; }
      .hud-slot { width: 48px; height: 48px; box-sizing: border-box; border: 3px solid #444; background: rgba(0,0,0,.45); position: relative; }
      .hud-slot.sel { border-color: #fff; }
      .hud-slot i { position: absolute; inset: 6px; display: block; overflow: hidden; image-rendering: pixelated; }
      .hud-slot i s { display: block; text-decoration: none; }
      .hud-slot b { position: absolute; left: 3px; top: 1px; font: 11px monospace; color: #fff; }
      .hud-info { position: fixed; left: 10px; top: 10px; color: #fff; font: 14px sans-serif; background: rgba(0,0,0,.45); padding: 6px 10px; border-radius: 6px; white-space: pre; user-select: none; }
      .hud-info.click { cursor: pointer; }
      .hud-mods { position: fixed; right: 10px; top: 10px; display: flex; flex-direction: column; gap: 4px; align-items: flex-end; pointer-events: none; }
      .hud-mods div { color: #fff; font: 14px sans-serif; background: rgba(0,0,0,.45); padding: 4px 10px; border-radius: 6px; white-space: pre; }
      .hud-prompt { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; flex-direction: column; gap: 8px;
        background: rgba(0,0,0,.45); color: #fff; font: 20px sans-serif; text-align: center; pointer-events: none; }
      .hud-prompt small { font-size: 14px; opacity: .8; }
    `;
    document.head.appendChild(style);

    const cross = document.createElement("div");
    cross.className = "hud-cross";
    parent.appendChild(cross);

    const bar = document.createElement("div");
    bar.className = "hud-bar";
    game.hotbar.forEach((id, i) => {
      const def = game.world.registry.get(id);
      const slot = document.createElement("div");
      slot.className = "hud-slot";
      slot.title = def.name;
      const icon = slotIcon(def, game.world.registry.tilesOf(id), tileUrl);
      const face = document.createElement("i");
      const top = document.createElement("s");
      const side = document.createElement("s");
      top.style.cssText = `height:30%;background:${icon.top}`;
      side.style.cssText = `height:70%;background:${icon.side}`;
      face.append(top, side);
      const label = document.createElement("b");
      label.textContent = String(i + 1);
      slot.append(face, label);
      bar.appendChild(slot);
      this.slots.push(slot);
    });
    parent.appendChild(bar);

    this.info = document.createElement("div");
    this.info.className = "hud-info";
    this.info.style.display = "none";
    parent.appendChild(this.info);

    this.modBox = document.createElement("div");
    this.modBox.className = "hud-mods";
    parent.appendChild(this.modBox);

    this.prompt = document.createElement("div");
    this.prompt.className = "hud-prompt";
    this.prompt.innerHTML =
      "Cliquer pour jouer<small>ZQSD / WASD : se déplacer · Espace : sauter · Maj : courir<br>Clic gauche : casser · Clic droit : poser · 1-9 / molette : bloc · Échap : pause</small>";
    parent.appendChild(this.prompt);
  }

  /** Texte d'information en haut à gauche (code de salle, joueurs). Vide = masqué. */
  setInfo(text: string, onClick?: () => void): void {
    if (text === this.infoText) return;
    this.infoText = text;
    this.info.textContent = text;
    this.info.style.display = text ? "block" : "none";
    this.info.classList.toggle("click", !!onClick);
    this.info.onclick = onClick ?? null;
  }

  setLocked(locked: boolean): void {
    this.locked = locked;
    this.refreshPrompt();
  }

  /** Masque le message « cliquer pour jouer » pendant la saisie du chat. */
  setChatOpen(open: boolean): void {
    this.chatOpen = open;
    this.refreshPrompt();
  }

  private refreshPrompt(): void {
    this.prompt.style.display = this.locked || this.chatOpen ? "none" : "flex";
  }

  /** Ligne d'information ajoutée par un mod (null la retire). Texte brut uniquement. */
  setModLine(key: string, text: string | null): void {
    let el = this.modLines.get(key);
    if (text === null) {
      el?.remove();
      this.modLines.delete(key);
      return;
    }
    if (!el) {
      el = document.createElement("div");
      this.modLines.set(key, el);
      this.modBox.appendChild(el);
    }
    el.textContent = text;
  }

  update(): void {
    if (this.shown === this.game.selected) return;
    this.shown = this.game.selected;
    this.slots.forEach((s, i) => s.classList.toggle("sel", i === this.shown));
  }
}
