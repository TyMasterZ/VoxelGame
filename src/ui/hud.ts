import type { Game } from "../game";
import { HOTBAR_SIZE } from "../inventory";
import { CELL_CSS, renderCell } from "./itemCell";

/** Réticule, hotbar et message « cliquer pour jouer ». */
export class Hud {
  private slots: HTMLElement[] = [];
  private prompt: HTMLElement;
  private shown = -1;
  private shownRev = -1;
  private info: HTMLElement;
  private infoText = "";
  private modBox: HTMLElement;
  private modLines = new Map<string, HTMLElement>();
  private locked = false;
  private overlayOpen = false;

  constructor(
    parent: HTMLElement,
    private game: Game,
    /** Fournit l'image d'une tuile de texture (atlas) pour les icônes de la hotbar. */
    private tileUrl: (tile: number) => string | null = () => null,
  ) {
    const style = document.createElement("style");
    style.textContent = `${CELL_CSS}
      .hud-cross { position: fixed; left: 50%; top: 50%; width: 18px; height: 18px; margin: -9px 0 0 -9px; pointer-events: none; }
      .hud-cross::before, .hud-cross::after { content: ""; position: absolute; background: #fff; mix-blend-mode: difference; }
      .hud-cross::before { left: 8px; top: 0; width: 2px; height: 18px; }
      .hud-cross::after { top: 8px; left: 0; height: 2px; width: 18px; }
      .hud-bar { position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%); display: flex; gap: 6px; pointer-events: none; }
      .cell.sel { border-color: #fff; }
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
    for (let i = 0; i < HOTBAR_SIZE; i++) {
      const slot = document.createElement("div");
      slot.className = "cell";
      bar.appendChild(slot);
      this.slots.push(slot);
    }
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
      "Cliquer pour jouer<small>ZQSD / WASD : se déplacer · Espace : sauter · Maj : courir<br>Clic gauche : casser (le bloc est ramassé) · Clic droit : poser (consomme un bloc) · 1-9 / molette : bloc · E : inventaire · Échap : pause</small>";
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

  /** Masque le message « cliquer pour jouer » pendant la saisie du chat ou l'écran d'inventaire. */
  setOverlayOpen(open: boolean): void {
    this.overlayOpen = open;
    this.refreshPrompt();
  }

  private refreshPrompt(): void {
    this.prompt.style.display = this.locked || this.overlayOpen ? "none" : "flex";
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
    const inv = this.game.inventory;
    if (this.shownRev !== inv.revision) {
      this.shownRev = inv.revision;
      const registry = this.game.world.registry;
      this.slots.forEach((s, i) => renderCell(s, inv.slots[i] ?? null, registry, this.tileUrl, String(i + 1)));
    }
    if (this.shown === this.game.selected) return;
    this.shown = this.game.selected;
    this.slots.forEach((s, i) => s.classList.toggle("sel", i === this.shown));
  }
}
