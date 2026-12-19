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
  private openState = false;

  constructor(parent: HTMLElement, private callbacks: ChatCallbacks) {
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
    this.form.appendChild(this.input);
    this.root.append(this.log, this.form);
    parent.appendChild(this.root);

    this.input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        const text = this.input.value.trim();
        this.close();
        if (text) this.callbacks.onSubmit(text);
      } else if (e.key === "Escape") {
        this.close();
      }
    });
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
    this.input.focus();
  }

  close(): void {
    if (!this.openState) return;
    this.openState = false;
    this.root.classList.remove("open");
    this.input.value = "";
    this.input.blur();
    this.callbacks.onClose();
  }
}
