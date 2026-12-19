import type { Game } from "../game";
import { HOTBAR_SIZE, INVENTORY_SIZE } from "../inventory";
import { CELL_CSS, renderCell } from "./itemCell";

/** Écran d'inventaire (touche E) : réserve de 27 cases au-dessus, hotbar en dessous, pile du curseur qui suit la souris. */
export class InventoryScreen {
  private root: HTMLElement;
  private cells: HTMLElement[] = [];
  private floating: HTMLElement;
  private shown = -1;
  private openState = false;

  constructor(
    parent: HTMLElement,
    private game: Game,
    private tileUrl: (tile: number) => string | null,
    private onClose: () => void,
  ) {
    const style = document.createElement("style");
    style.textContent = `${CELL_CSS}
      .inv { position: fixed; inset: 0; z-index: 6; display: none; align-items: center; justify-content: center; background: rgba(0,0,0,.55); font: 14px sans-serif; color: #fff; user-select: none; }
      .inv.open { display: flex; }
      .inv-panel { background: rgba(30,30,34,.96); padding: 14px 16px 16px; border-radius: 8px; border: 1px solid #555; }
      .inv-panel h2 { margin: 0 0 10px; font-size: 16px; font-weight: normal; }
      .inv-grid { display: grid; grid-template-columns: repeat(${HOTBAR_SIZE}, 48px); gap: 4px; }
      .inv-grid .cell { cursor: pointer; }
      .inv-grid .cell:hover { border-color: #aaa; }
      .inv-gap { height: 12px; }
      .inv-hint { margin-top: 10px; font-size: 12px; opacity: .75; }
      .inv-float { position: fixed; left: 0; top: 0; width: 48px; height: 48px; pointer-events: none; z-index: 7; display: none; }
      .inv-float .cell { background: none; border: 0; }
    `;
    document.head.appendChild(style);

    this.root = document.createElement("div");
    this.root.className = "inv";
    const panel = document.createElement("div");
    panel.className = "inv-panel";
    const title = document.createElement("h2");
    title.textContent = "Inventaire";
    panel.appendChild(title);

    const storage = document.createElement("div");
    storage.className = "inv-grid";
    const hotbar = document.createElement("div");
    hotbar.className = "inv-grid";
    for (let i = 0; i < INVENTORY_SIZE; i++) {
      const cell = document.createElement("div");
      cell.className = "cell";
      cell.addEventListener("mousedown", (e) => {
        if (e.button !== 0 && e.button !== 2) return;
        e.preventDefault();
        this.game.inventory.click(i, e.button === 0 ? "left" : "right");
        this.refresh();
      });
      cell.addEventListener("contextmenu", (e) => e.preventDefault());
      this.cells.push(cell);
      (i < HOTBAR_SIZE ? hotbar : storage).appendChild(cell);
    }
    const gap = document.createElement("div");
    gap.className = "inv-gap";
    panel.append(storage, gap, hotbar);

    const hint = document.createElement("div");
    hint.className = "inv-hint";
    hint.textContent = "Clic gauche : prendre / déposer · Clic droit : moitié / un seul · E ou Échap : fermer";
    panel.appendChild(hint);
    this.root.appendChild(panel);
    parent.appendChild(this.root);

    this.floating = document.createElement("div");
    this.floating.className = "inv-float";
    const fc = document.createElement("div");
    fc.className = "cell";
    this.floating.appendChild(fc);
    parent.appendChild(this.floating);

    this.root.addEventListener("mousemove", (e) => this.moveFloating(e));
    this.root.addEventListener("contextmenu", (e) => e.preventDefault());
    // Le même appui sur E qui ouvre l'écran (traité par Input, qui appelle preventDefault) ne doit pas aussitôt le refermer.
    window.addEventListener("keydown", (e) => {
      if (this.openState && !e.repeat && !e.defaultPrevented && (e.code === "KeyE" || e.code === "Escape")) {
        e.preventDefault();
        this.close();
      }
    });
  }

  get isOpen(): boolean {
    return this.openState;
  }

  open(): void {
    this.openState = true;
    this.root.classList.add("open");
    this.refresh();
  }

  close(): void {
    if (!this.openState) return;
    this.openState = false;
    this.game.inventory.releaseCursor();
    this.root.classList.remove("open");
    this.floating.style.display = "none";
    this.onClose();
  }

  private moveFloating(e: MouseEvent): void {
    this.floating.style.transform = `translate(${e.clientX - 24}px, ${e.clientY - 24}px)`;
  }

  private refresh(): void {
    const inv = this.game.inventory;
    const registry = this.game.world.registry;
    this.shown = inv.revision;
    this.cells.forEach((cell, i) => renderCell(cell, inv.slots[i] ?? null, registry, this.tileUrl, i < HOTBAR_SIZE ? String(i + 1) : undefined));
    this.floating.style.display = inv.cursor ? "block" : "none";
    const fc = this.floating.firstElementChild as HTMLElement;
    renderCell(fc, inv.cursor, registry, this.tileUrl);
  }

  /** À appeler chaque frame : redessine si l'inventaire a changé (ramassage pendant que l'écran est ouvert). */
  update(): void {
    if (this.openState && this.shown !== this.game.inventory.revision) this.refresh();
  }
}
