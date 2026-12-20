import { describe, expect, test, vi } from "vitest";
import { parseModPackage } from "../src/modding/package";
import { PING_TIMEOUT_MS, ScriptedMod } from "../src/modding/scripted";
import { MAX_UNZIPPED_BYTES, readZip } from "../src/modding/zip";
import { type FakeWorker, fakeWorkers, flush } from "./helpers/fakeWorkers";
import { makeZip } from "./helpers/zip";

const KIB = 1024;

describe("zip : bombes de décompression", () => {
  test("plusieurs entrées qui pointent vers les mêmes octets sont refusées", async () => {
    const zip = makeZip([
      { name: "a/main.js", data: "x".repeat(2000) },
      { name: "b/main.js", data: "x".repeat(2000) },
    ]);
    // L'annuaire central de la 2e entrée vise le même en-tête local que la 1re (offset 0).
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    let eocd = zip.length - 22;
    while (view.getUint32(eocd, true) !== 0x06054b50) eocd--;
    let p = view.getUint32(eocd + 16, true);
    p += 46 + "a/main.js".length; // 2e entrée centrale
    expect(view.getUint32(p, true)).toBe(0x02014b50);
    view.setUint32(p + 42, 0, true);
    await expect(readZip(zip, () => 1_000_000)).rejects.toThrow(/chevauchent/);
  });

  test("un total décompressé trop grand est refusé, même si chaque fichier est sous sa limite", async () => {
    const big = "y".repeat(300 * KIB);
    const entries = Array.from({ length: 8 }, (_, i) => ({ name: `d${i}/main.js`, data: big + i }));
    expect(entries.length * 300 * KIB).toBeGreaterThan(MAX_UNZIPPED_BYTES);
    await expect(readZip(makeZip(entries), () => 512 * KIB)).rejects.toThrow(/Mio une fois décompressée/);
  });

  test("un mod normal reste accepté", async () => {
    const out = await readZip(makeZip([{ name: "m/mod.json", data: "{}" }, { name: "m/main.js", data: "z".repeat(100 * KIB) }]), () => 512 * KIB);
    expect(out.size).toBe(2);
  });
});

function pkg() {
  const r = parseModPackage(new Map([
    ["mod.json", JSON.stringify({ id: "boucle", name: "Boucle", version: "1.0.0", apiVersion: 1 })],
    ["main.js", "m"],
  ]));
  if (!r.ok) throw new Error(r.error);
  return r.pkg;
}

async function started(onInit: (api: { on: (e: string, h: () => void) => void }) => void = () => {}) {
  const w = fakeWorkers({ m: { default: onInit } });
  const clock = { t: 0 };
  const log = vi.fn();
  const mod = new ScriptedMod(pkg(), { createWorker: w.createWorker, log, now: () => clock.t });
  await mod.init();
  return { mod, w, clock, log, worker: w.created[0] as FakeWorker };
}

describe("mods scriptés : script bloqué ou bavard", () => {
  test("un script qui répond aux sondes n'est jamais coupé", async () => {
    const { mod, clock } = await started();
    for (let i = 0; i < 10; i++) {
      mod.watch();
      await flush();
      clock.t += PING_TIMEOUT_MS; // chaque tour la sonde précédente a reçu sa réponse
    }
    expect(mod.disabled).toBe(false);
  });

  test("un script bloqué (aucune réponse à la sonde) est arrêté après le délai", async () => {
    const { mod, clock, worker, log } = await started();
    worker.postMessage = () => {}; // Worker gelé : les messages ne sont plus traités
    mod.watch(); // sonde envoyée
    clock.t += PING_TIMEOUT_MS - 1;
    mod.watch();
    expect(mod.disabled).toBe(false);
    clock.t += 2;
    mod.watch();
    expect(mod.disabled).toBe(true);
    expect(worker.terminated).toBe(true);
    expect(log).toHaveBeenCalledWith("boucle", "error", expect.stringContaining("ne répond plus"));
  });

  test("un script qui tarde à répondre ne reçoit plus d'événements (sa file ne grossit pas)", async () => {
    const { mod, clock, worker } = await started((api) => api.on("tick", () => {}));
    await flush();
    const sent: unknown[] = [];
    worker.postMessage = (m) => void sent.push(m);
    mod.watch();
    sent.length = 0;
    mod.emit("tick", { dt: 1 });
    expect(sent).toHaveLength(1); // sonde récente : on envoie encore
    clock.t += 2500;
    mod.emit("tick", { dt: 1 });
    expect(sent).toHaveLength(1); // plus d'envoi
  });

  test("un déluge de messages du Worker coupe le mod", async () => {
    const { mod, worker, log } = await started();
    for (let i = 0; i < 4100; i++) worker.raw({ t: "log", text: "x" });
    await flush();
    expect(mod.disabled).toBe(true);
    expect(log).toHaveBeenCalledWith("boucle", "error", expect.stringContaining("trop de messages"));
  });

  test("un usage normal (quelques centaines de messages) ne déclenche rien", async () => {
    const { mod, worker } = await started();
    for (let i = 0; i < 500; i++) worker.raw({ t: "log", text: "x" });
    await flush();
    expect(mod.disabled).toBe(false);
  });
});
