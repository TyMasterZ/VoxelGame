import { DEFAULT_FACE_CHUNKS, MAX_FACE_CHUNKS, MIN_FACE_CHUNKS, newProfile, type WorldProfile } from "../world/profile";

export type MenuChoice =
  | { kind: "solo"; name: string; profile: WorldProfile }
  | { kind: "continue"; name: string }
  | { kind: "host"; name: string; profile: WorldProfile }
  | { kind: "continue-host"; name: string }
  | { kind: "join"; name: string; code: string };

const NAME_KEY = "agaf.name";
const VIEW_KEY = "agaf.viewDistance";
export const DEFAULT_VIEW_DISTANCE = 7;
const SIZE_KEY = "agaf.worldChunks";
const TYPE_KEY = "agaf.worldType";

/** Distance de vue choisie (en chunks), bornée ; mémorisée par le navigateur. */
export function savedViewDistance(): number {
  const n = Number(localStorage.getItem(VIEW_KEY));
  return Number.isFinite(n) && n >= 3 && n <= 12 ? Math.round(n) : DEFAULT_VIEW_DISTANCE;
}

export interface MenuOptions {
  onMods?: () => void;
  /** Description de la sauvegarde solo existante (ex. date), le cas échéant. */
  save?: string;
  /** Idem pour la partie hébergée. */
  hostSave?: string;
}

/**
 * Menu principal. `onChoose` démarre la partie et renvoie un message d'erreur (le menu
 * reste ouvert) ou null (le menu se ferme). La promesse se résout quand une partie démarre.
 */
export function showMenu(onChoose: (choice: MenuChoice) => Promise<string | null>, message?: string, { onMods, save, hostSave }: MenuOptions = {}): Promise<void> {
  return new Promise((resolve) => {
    const style = document.createElement("style");
    style.textContent = `
      .menu { position: fixed; inset: 0; z-index: 10; display: flex; align-items: center; justify-content: center;
        background: linear-gradient(#87ceeb, #3d6b2e); font-family: sans-serif; }
      .menu-box { background: rgba(0,0,0,.65); color: #fff; padding: 28px 32px; border-radius: 10px; width: 340px; display: flex; flex-direction: column; gap: 12px; }
      .menu-box h1 { margin: 0 0 4px; text-align: center; letter-spacing: 6px; }
      .menu-box input, .menu-box button { font: 16px sans-serif; padding: 10px; border-radius: 6px; border: 0; box-sizing: border-box; }
      .menu-box input { width: 100%; }
      .menu-box button { background: #4caf50; color: #fff; cursor: pointer; }
      .menu-box button:disabled { background: #666; cursor: wait; }
      .menu-row { display: flex; gap: 8px; }
      .menu-row input { flex: 1; text-transform: uppercase; letter-spacing: 2px; }
      .menu-view { font-size: 14px; display: flex; flex-direction: column; gap: 4px; }
      .menu-box small { opacity: .8; }
      .menu-status { min-height: 1.3em; font-size: 14px; text-align: center; }
      .menu-status.err { color: #ff8a80; }
    `;
    document.head.appendChild(style);

    const root = document.createElement("div");
    root.className = "menu";
    root.innerHTML = `
      <div class="menu-box">
        <h1>AGAF</h1>
        <input id="m-name" maxlength="16" placeholder="Votre pseudo" autocomplete="off" />
        ${save ? `<button id="m-continue">Continuer la partie solo<br><small>${save}</small></button>` : ""}
        <div class="menu-row">
          <select id="m-type" title="Type de monde">
            <option value="bounded">Monde borné (mur invisible)</option>
            <option value="torus">Tore (les bords se rejoignent)</option>
            <option value="test">Monde de test (plat, bassin d'eau au centre)</option>
          </select>
          <input id="m-size" type="number" min="${MIN_FACE_CHUNKS}" max="${MAX_FACE_CHUNKS}" title="Côté du monde, en chunks (1 chunk = 16 blocs)" style="text-transform:none" />
        </div>
        <small>Côté du monde en chunks (1 chunk = 16 blocs), pour une nouvelle partie solo ou hébergée</small>
        <button id="m-solo">${save ? "Nouvelle partie solo" : "Jouer en solo"}</button>
        ${hostSave ? `<button id="m-host-continue">Reprendre la partie hébergée<br><small>${hostSave}</small></button>` : ""}
        <button id="m-host">${hostSave ? "Héberger une nouvelle partie" : "Héberger une partie"}</button>
        <button id="m-mods">Mods…</button>
        <div class="menu-row">
          <input id="m-code" maxlength="9" placeholder="Code de salle" autocomplete="off" />
          <button id="m-join">Rejoindre</button>
        </div>
        <label class="menu-view">Distance de vue : <b id="m-view-val"></b> chunks<input id="m-view" type="range" min="3" max="12" step="1" /></label>
        <div class="menu-status" id="m-status" role="status"></div>
      </div>`;
    document.body.appendChild(root);

    const $ = <T extends HTMLElement>(id: string) => root.querySelector<T>(`#${id}`)!;
    const nameInput = $<HTMLInputElement>("m-name");
    const codeInput = $<HTMLInputElement>("m-code");
    const status = $("m-status");
    const buttons = [...root.querySelectorAll("button")];
    nameInput.value = localStorage.getItem(NAME_KEY) ?? "";
    const view = $<HTMLInputElement>("m-view");
    const viewVal = $("m-view-val");
    view.value = String(savedViewDistance());
    viewVal.textContent = view.value;
    view.addEventListener("input", () => {
      viewVal.textContent = view.value;
      localStorage.setItem(VIEW_KEY, view.value);
    });

    const setStatus = (text: string, error = false) => {
      status.textContent = text;
      status.classList.toggle("err", error);
    };
    if (message) setStatus(message, true);

    const go = async (make: (name: string) => MenuChoice) => {
      const name = nameInput.value.trim();
      localStorage.setItem(NAME_KEY, name);
      buttons.forEach((b) => (b.disabled = true));
      setStatus("Connexion…");
      let error: string | null;
      try {
        error = await onChoose(make(name));
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      if (error === null) {
        root.remove();
        style.remove();
        resolve();
        return;
      }
      setStatus(error, true);
      buttons.forEach((b) => (b.disabled = false));
    };

    const typeSelect = $<HTMLSelectElement>("m-type");
    const sizeInput = $<HTMLInputElement>("m-size");
    const savedType = localStorage.getItem(TYPE_KEY);
    typeSelect.value = savedType === "torus" || savedType === "test" ? savedType : "bounded";
    sizeInput.value = localStorage.getItem(SIZE_KEY) ?? String(DEFAULT_FACE_CHUNKS);
    /** Monde choisi dans le menu ; null (avec message) si la taille est hors limites. */
    const chosenProfile = (): WorldProfile | null => {
      const n = Math.round(Number(sizeInput.value));
      if (!Number.isFinite(n) || n < MIN_FACE_CHUNKS || n > MAX_FACE_CHUNKS) {
        setStatus(`Taille du monde : de ${MIN_FACE_CHUNKS} à ${MAX_FACE_CHUNKS} chunks.`, true);
        return null;
      }
      const kind = typeSelect.value === "torus" ? "torus" : typeSelect.value === "test" ? "test" : "bounded";
      localStorage.setItem(SIZE_KEY, String(n));
      localStorage.setItem(TYPE_KEY, kind);
      return newProfile(kind, n);
    };
    $("m-mods").addEventListener("click", () => onMods?.());
    root.querySelector("#m-continue")?.addEventListener("click", () => void go((name) => ({ kind: "continue", name })));
    $("m-solo").addEventListener("click", () => {
      if (save && !confirm("Une partie solo est déjà sauvegardée : une nouvelle partie va la remplacer. Continuer ?")) return;
      const profile = chosenProfile();
      if (profile) void go((name) => ({ kind: "solo", name, profile }));
    });
    root.querySelector("#m-host-continue")?.addEventListener("click", () => void go((name) => ({ kind: "continue-host", name })));
    $("m-host").addEventListener("click", () => {
      if (hostSave && !confirm("Une partie hébergée est déjà sauvegardée : une nouvelle partie va la remplacer. Continuer ?")) return;
      const profile = chosenProfile();
      if (profile) void go((name) => ({ kind: "host", name, profile }));
    });
    $("m-join").addEventListener("click", () => void go((name) => ({ kind: "join", name, code: codeInput.value })));
    codeInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") $<HTMLButtonElement>("m-join").click();
    });
  });
}
