import type { CommandSpec } from "../commands";
import { CommandCompleter } from "./commandCompleter";

const MAX_LINES = 60;
const FADE_MS = 12_000;

export interface ChatCallbacks {
  onSubmit(text: string): void;
  onClose(): void;
}

/** Journal de discussion + ligne de saisie. Tout le texte est inséré via textContent (jamais en HTML). */
export class ChatUi {
  private root: HTMLElement;
  private log: HTMLElement;
  private form: HTMLElement;
  private input: HTMLInputElement;
  private suggest: HTMLElement;
  private completer: CommandCompleter;
  private openState = false;

  /** `commands` : commandes disponibles (jeu + mods), relues à chaque saisie pour la complétion par Tab. */
  constructor(parent: HTMLElement, private callbacks: ChatCallbacks, commands: () => CommandSpec[] = () => []) {
    this.completer = new CommandCompleter(commands);
    const style = document.createElement("style");
    style.textContent = `
      .chat { position: fixed; left: 10px; bottom: 80px; width: min(520px, 60vw); z-index: 5; font: 14px sans-serif; color: #fff; pointer-events: none; }
      .chat-log { display: flex; flex-direction: column; justify-content: flex-end; max-height: 8.5em; overflow: hidden; }
      .chat.open .chat-log { max-height: 22em; overflow-y: auto; }
      .chat-line { background: rgba(0,0,0,.45); padding: 2px 8px; margin-top: 1px; word-break: break-word; transition: opacity 1s; }
      .chat-line.old { opacity: 0; height: 0; padding: 0; margin: 0; overflow: hidden; }
      .chat.open .chat-line.old { opacity: 1; height: auto; padding: 2px 8px; margin-top: 1px; }
      .chat-line.system { color: #ffe08a; font-style: italic; }
      .chat-line b { color: #9ad1ff; }
      .chat-form { display: none; margin-top: 4px; pointer-events: auto; }
      .chat.open .chat-form { display: block; }
      .chat-suggest { display: none; background: rgba(0,0,0,.75); border-radius: 4px; margin-bottom: 3px; padding: 3px 0; max-height: 11em; overflow: hidden; }
      .chat-suggest.show { display: block; }
      .chat-suggest div { padding: 1px 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .chat-suggest .sel { background: rgba(154,209,255,.35); }
      .chat-suggest .label { color: #9ad1ff; }
      .chat-suggest .detail { color: #bbb; margin-left: .8em; }
      .chat-suggest .hint { color: #ffe08a; font-style: italic; }
      .chat-form input { width: 100%; box-sizing: border-box; font: 14px sans-serif; padding: 6px 8px; border: 0; border-radius: 4px; background: rgba(0,0,0,.7); color: #fff; }
    `;
    document.head.appendChild(style);

    this.root = document.createElement("div");
    this.root.className = "chat";
    this.log = document.createElement("div");
    this.log.className = "chat-log";
    this.form = document.createElement("div");
    this.form.className = "chat-form";
    this.input = document.createElement("input");
    this.input.maxLength = 200;
    this.input.placeholder = "Message, ou /commande (/help)";
    this.input.autocomplete = "off";
    this.suggest = document.createElement("div");
    this.suggest.className = "chat-suggest";
    this.form.append(this.suggest, this.input);
    this.root.append(this.log, this.form);
    parent.appendChild(this.root);

    // Le joueur tape lui-même : la liste repart du texte saisi.
    this.input.addEventListener("input", () => {
      this.completer.reset();
      this.refreshSuggestions();
    });
    this.input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Tab") {
        e.preventDefault(); // pas de saut de focus
        const next = this.completer.tab(this.input.value, e.shiftKey);
        if (next !== null) this.input.value = next;
        this.refreshSuggestions();
        return;
      }
      if (e.key === " " && !e.ctrlKey && !e.altKey && !e.metaKey && this.input.selectionStart === this.input.value.length) {
        const next = this.completer.space(this.input.value);
        if (next !== null) {
          e.preventDefault();
          this.input.value = next;
          this.refreshSuggestions();
          return;
        }
      }
      if (e.key === "Enter") {
        const text = this.input.value.trim();
        this.close();
        if (text) this.callbacks.onSubmit(text);
      } else if (e.key === "Escape") {
        this.close();
      }
    });
  }

  /** Affiche les commandes ou les arguments qui correspondent au texte saisi (après un « / » en tête). */
  private refreshSuggestions(): void {
    const view = this.completer.view(this.input.value);
    this.suggest.replaceChildren();
    if (view.kind === "none" || (view.items.length === 0 && !view.hint)) {
      this.suggest.classList.remove("show");
      return;
    }
    view.items.forEach((item, i) => {
      const row = document.createElement("div");
      if (i === view.selected) row.className = "sel";
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = item.label;
      row.append(label);
      if (item.detail) {
        const detail = document.createElement("span");
        detail.className = "detail";
        detail.textContent = item.detail;
        row.append(detail);
      }
      this.suggest.append(row);
    });
    if (view.hint) {
      const hint = document.createElement("div");
      hint.className = "hint";
      hint.textContent = view.hint;
      this.suggest.append(hint);
    }
    this.suggest.classList.add("show");
    this.suggest.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
  }

  get isOpen(): boolean {
    return this.openState;
  }

  add(from: string, text: string, kind: "chat" | "system" = "chat"): void {
    const line = document.createElement("div");
    line.className = `chat-line${kind === "system" ? " system" : ""}`;
    if (kind === "chat") {
      const name = document.createElement("b");
      name.textContent = `${from} `;
      line.append(name, document.createTextNode(text));
    } else {
      line.textContent = `${from} : ${text}`;
    }
    this.log.appendChild(line);
    while (this.log.childElementCount > MAX_LINES) this.log.firstElementChild?.remove();
    this.log.scrollTop = this.log.scrollHeight;
    setTimeout(() => line.classList.add("old"), FADE_MS);
  }

  open(prefill = ""): void {
    if (this.openState) return;
    this.openState = true;
    document.exitPointerLock();
    this.root.classList.add("open");
    this.input.value = prefill;
    this.completer.reset();
    this.refreshSuggestions();
    this.input.focus();
  }

  close(): void {
    if (!this.openState) return;
    this.openState = false;
    this.root.classList.remove("open");
    this.input.value = "";
    this.completer.reset();
    this.refreshSuggestions();
    this.input.blur();
    this.callbacks.onClose();
  }
}
