import { decodeModFile, modFileLimit, readModZip } from "../modding/files";
import type { ModManager } from "../modding/manager";
import { MAX_ZIP_BYTES } from "../modding/zip";

// Le mod exemple est embarqué dans le jeu et peut être installé d'un clic.
const exampleSources = import.meta.glob("../../mods/example/*", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

// Textures PNG du mod exemple, en URL de données (« data:image/png;base64,… »).
const exampleTextures = import.meta.glob("../../mods/example/textures/*.png", { query: "?inline", import: "default", eager: true }) as Record<string, string>;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function readFolder(files: FileList): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const f of Array.from(files)) {
    const path = ((f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name).replace(/\\/g, "/");
    const max = modFileLimit(path);
    if (max === null) continue;
    if (f.size > max) throw new Error(`${path.split("/").pop()} dépasse ${max / 1024} Kio`);
    out.set(path, decodeModFile(path, new Uint8Array(await f.arrayBuffer())));
  }
  return out;
}

async function readZipFile(file: File): Promise<Map<string, string>> {
  if (file.size > MAX_ZIP_BYTES) throw new Error(`Archive trop lourde (${MAX_ZIP_BYTES / 1024 / 1024} Mio maximum)`);
  return readModZip(new Uint8Array(await file.arrayBuffer()));
}

/** Écran de gestion des mods (installation depuis un dossier, activation, suppression). */
export function showModsScreen(manager: ModManager, onClose: () => void): void {
  const style = document.createElement("style");
  style.textContent = `
    .mods { position: fixed; inset: 0; z-index: 20; display: flex; align-items: center; justify-content: center; background: rgba(0,0,0,.7); font-family: sans-serif; }
    .mods-box { background: #1d2a1d; color: #fff; padding: 22px 26px; border-radius: 10px; width: min(560px, 92vw); max-height: 86vh; overflow: auto; display: flex; flex-direction: column; gap: 12px; }
    .mods-box h2 { margin: 0; }
    .mods-warn { font-size: 13px; background: rgba(255,200,0,.15); border-left: 3px solid #ffc800; padding: 8px 10px; }
    .mods-row { display: flex; gap: 10px; align-items: flex-start; background: rgba(255,255,255,.07); padding: 8px 10px; border-radius: 6px; }
    .mods-row .info { flex: 1; font-size: 14px; }
    .mods-row .info small { display: block; opacity: .75; }
    .mods-row .err { color: #ff8a80; }
    .mods-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .mods-box button { font: 14px sans-serif; padding: 8px 12px; border: 0; border-radius: 6px; background: #4caf50; color: #fff; cursor: pointer; }
    .mods-box button.sec { background: #555; }
    .mods-box button.danger { background: #b23b3b; }
    .mods-status { min-height: 1.3em; font-size: 14px; }
    .mods-status.err { color: #ff8a80; }
  `;
  document.head.appendChild(style);

  const root = document.createElement("div");
  root.className = "mods";
  const box = document.createElement("div");
  box.className = "mods-box";
  root.appendChild(box);
  document.body.appendChild(root);

  const status = document.createElement("div");
  status.className = "mods-status";
  status.setAttribute("role", "status");
  const setStatus = (text: string, err = false) => {
    status.textContent = text;
    status.classList.toggle("err", err);
  };

  const picker = document.createElement("input");
  picker.type = "file";
  picker.multiple = true;
  picker.setAttribute("webkitdirectory", "");
  picker.style.display = "none";
  const zipPicker = document.createElement("input");
  zipPicker.type = "file";
  zipPicker.accept = ".zip,application/zip";
  zipPicker.style.display = "none";

  const render = () => {
    box.replaceChildren();
    const h = document.createElement("h2");
    h.textContent = "Mods";
    const warn = document.createElement("div");
    warn.className = "mods-warn";
    warn.textContent =
      "Un mod à script exécute du code tiers dans votre navigateur. Il est isolé dans un Worker, mais cette isolation n'est pas complète : n'activez que des mods de confiance. En multijoueur, vous devez avoir exactement les mêmes mods que l'hôte.";
    box.append(h, warn);

    const list = manager.list();
    if (list.length === 0) {
      const empty = document.createElement("div");
      empty.textContent = "Aucun mod installé.";
      box.appendChild(empty);
    }
    for (const m of list) {
      const row = document.createElement("div");
      row.className = "mods-row";
      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = m.enabled;
      check.disabled = !!m.error;
      check.setAttribute("aria-label", `Activer ${m.name}`);
      check.addEventListener("change", async () => {
        if (check.checked && m.scripted && !confirm(`« ${m.name} » exécute du code. L'activer ?`)) {
          check.checked = false;
          return;
        }
        try {
          await manager.setEnabled(m.id, check.checked);
          setStatus(`${m.name} ${check.checked ? "activé" : "désactivé"}.`);
        } catch (e) {
          check.checked = !check.checked; // l'enregistrement a échoué : la case reflète l'état réel
          setStatus(`Enregistrement impossible : ${errorText(e)}`, true);
        }
      });
      const info = document.createElement("div");
      info.className = "info";
      const title = document.createElement("b");
      title.textContent = `${m.name} `;
      const ver = document.createElement("span");
      ver.textContent = `${m.version}`;
      const detail = document.createElement("small");
      detail.textContent = m.error
        ? ""
        : `${m.id} · ${m.blockCount} bloc(s)${m.scripted ? " · script" : ""}${m.description ? " · " + m.description : ""}`;
      info.append(title, ver, detail);
      if (m.error) {
        const e = document.createElement("small");
        e.className = "err";
        e.textContent = `Invalide : ${m.error}`;
        info.appendChild(e);
      }
      const del = document.createElement("button");
      del.className = "danger";
      del.textContent = "Supprimer";
      del.addEventListener("click", async () => {
        try {
          await manager.remove(m.id);
          render();
          setStatus(`${m.name} supprimé.`);
        } catch (e) {
          setStatus(`Suppression impossible : ${errorText(e)}`, true);
        }
      });
      row.append(check, info, del);
      box.appendChild(row);
    }

    const actions = document.createElement("div");
    actions.className = "mods-actions";
    const importBtn = document.createElement("button");
    importBtn.textContent = "Importer un dossier de mod…";
    importBtn.addEventListener("click", () => picker.click());
    const zipBtn = document.createElement("button");
    zipBtn.textContent = "Importer un zip…";
    zipBtn.addEventListener("click", () => zipPicker.click());
    const exampleBtn = document.createElement("button");
    exampleBtn.className = "sec";
    exampleBtn.textContent = "Installer le mod exemple";
    exampleBtn.addEventListener("click", async () => {
      const files = new Map(Object.entries(exampleSources).map(([p, text]) => [`example/${p.split("/").pop()}`, text]));
      for (const [p, url] of Object.entries(exampleTextures)) files.set(`example/textures/${p.split("/").pop()}`, url.slice(url.indexOf(",") + 1));
      try {
        await install(files);
      } catch (e) {
        setStatus(`Installation impossible : ${errorText(e)}`, true);
      }
    });
    const close = document.createElement("button");
    close.className = "sec";
    close.textContent = "Fermer";
    close.addEventListener("click", () => {
      root.remove();
      style.remove();
      onClose();
    });
    actions.append(importBtn, zipBtn, exampleBtn, close);
    box.append(actions, status, picker, zipPicker);
  };

  const install = async (files: Map<string, string>) => {
    const r = await manager.install(files);
    render();
    if (r.ok) {
      const entry = manager.list().find((m) => m.id === r.id);
      setStatus(entry?.scripted && !entry.enabled ? `Mod « ${r.id} » installé. Il contient un script : cochez-le pour l'activer.` : `Mod « ${r.id} » installé.`);
    } else {
      setStatus(`Installation impossible : ${r.error}`, true);
    }
  };

  picker.addEventListener("change", async () => {
    try {
      if (picker.files && picker.files.length > 0) await install(await readFolder(picker.files));
    } catch (e) {
      setStatus(`Installation impossible : ${e instanceof Error ? e.message : String(e)}`, true);
    }
    picker.value = "";
  });

  zipPicker.addEventListener("change", async () => {
    try {
      const file = zipPicker.files?.[0];
      if (file) await install(await readZipFile(file));
    } catch (e) {
      setStatus(`Installation impossible : ${e instanceof Error ? e.message : String(e)}`, true);
    }
    zipPicker.value = "";
  });

  render();
}
