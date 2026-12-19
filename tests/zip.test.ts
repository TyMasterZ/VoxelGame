import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { decodeModFile, modFileLimit, readModZip } from "../src/modding/files";
import { ModManager } from "../src/modding/manager";
import { MemoryModStorage } from "../src/modding/storage";
import { MAX_ZIP_BYTES, readZip } from "../src/modding/zip";
import { evalModule, fakeWorkers } from "./helpers/fakeWorkers";
import { type ZipEntry, makeZip } from "./helpers/zip";

const any = () => 1_000_000;
const text = (b: Uint8Array | undefined) => new TextDecoder().decode(b);
const mj = JSON.stringify({ id: "zipmod", name: "Zip", version: "1.0.0", apiVersion: 1 });

/** Le mod exemple tel que l'archive d'un auteur le contiendrait, sous un dossier racine. */
function exampleZip(root = "example/", method = 8): Uint8Array {
  const dir = new URL("../mods/example/", import.meta.url);
  const entries: ZipEntry[] = ["mod.json", "blocks.json", "worldgen.json", "main.js"].map((n) => ({ name: `${root}${n}`, data: readFileSync(new URL(n, dir)), method }));
  for (const n of readdirSync(new URL("textures/", dir))) entries.push({ name: `${root}textures/${n}`, data: readFileSync(new URL(`textures/${n}`, dir)), method });
  return makeZip(entries);
}

describe("lecteur ZIP", () => {
  test("lit des entrées stockées et compressées, ignore dossiers et fichiers non voulus", async () => {
    const zip = makeZip([
      { name: "mod/", data: "", method: 0 },
      { name: "mod/mod.json", data: mj, method: 0 },
      { name: "mod/main.js", data: "export default () => {};".repeat(50) },
      { name: "mod/LISEZMOI.txt", data: "ignoré" },
    ]);
    const out = await readZip(zip, (p) => (p.endsWith(".txt") ? null : any()));
    expect([...out.keys()].sort()).toEqual(["mod/main.js", "mod/mod.json"]);
    expect(text(out.get("mod/mod.json"))).toBe(mj);
    expect(text(out.get("mod/main.js"))).toBe("export default () => {};".repeat(50));
  });

  test("normalise les séparateurs Windows des noms", async () => {
    const out = await readZip(makeZip([{ name: "mod\\textures\\a.png", data: "x" }]), any);
    expect([...out.keys()]).toEqual(["mod/textures/a.png"]);
  });

  test("un fichier ignoré peut être corrompu sans gêner la lecture", async () => {
    const zip = makeZip([{ name: "a.json", data: "{}" }, { name: "photo.jpg", data: "x", crc: 12345, flags: 1, method: 99 }]);
    const out = await readZip(zip, (p) => (p.endsWith(".json") ? any() : null));
    expect([...out.keys()]).toEqual(["a.json"]);
  });

  test("refuse ce qui n'est pas une archive ou qui est tronqué", async () => {
    await expect(readZip(new TextEncoder().encode("PK pas vraiment un zip"), any)).rejects.toThrow(/invalide/);
    await expect(readZip(new Uint8Array(), any)).rejects.toThrow(/invalide/);
    const zip = makeZip([{ name: "a.json", data: "{}" }]);
    await expect(readZip(zip.subarray(0, zip.length - 10), any)).rejects.toThrow(/invalide/);
  });

  test("refuse un fichier trop gros, déclaré ou réel (bombe de décompression)", async () => {
    await expect(readZip(makeZip([{ name: "a.json", data: "x".repeat(5000) }]), () => 1000)).rejects.toThrow(/dépasse/);
    // en-tête qui ment : taille déclarée petite, contenu réel énorme
    const bomb = makeZip([{ name: "a.json", data: Buffer.alloc(2_000_000, 0), size: 10 }]);
    expect(bomb.length).toBeLessThan(10_000);
    await expect(readZip(bomb, () => 1000)).rejects.toThrow(/dépasse/);
  });

  test("refuse une somme de contrôle fausse, des données corrompues, une taille incohérente", async () => {
    await expect(readZip(makeZip([{ name: "a.json", data: "{}", crc: 1 }]), any)).rejects.toThrow(/corrompu/);
    await expect(readZip(makeZip([{ name: "a.json", data: "{}", raw: Uint8Array.from([0xff, 0xff, 0xff, 0xff]) }]), any)).rejects.toThrow(/corrompues/);
    await expect(readZip(makeZip([{ name: "a.json", data: "{}", method: 0, size: 5 }]), any)).rejects.toThrow(/invalide/);
  });

  test("refuse chiffrement, méthode inconnue, doublons, ZIP64 et trop d'entrées", async () => {
    await expect(readZip(makeZip([{ name: "a.json", data: "{}", flags: 1 }]), any)).rejects.toThrow(/chiffré/);
    await expect(readZip(makeZip([{ name: "a.json", data: "{}", method: 12 }]), any)).rejects.toThrow(/méthode/);
    await expect(readZip(makeZip([{ name: "a.json", data: "{}" }, { name: "a.json", data: "{}" }]), any)).rejects.toThrow(/double/);
    await expect(readZip(makeZip([{ name: "a.json", data: "{}" }], { eocdEntries: 0xffff }), any)).rejects.toThrow(/ZIP64/);
    await expect(readZip(makeZip([{ name: "a.json", data: "{}" }], { eocdEntries: 60000 }), any)).rejects.toThrow(/trop de fichiers/);
  });

  test("refuse une archive plus lourde que la limite", async () => {
    await expect(readZip(new Uint8Array(MAX_ZIP_BYTES + 1), any)).rejects.toThrow(/trop lourde/);
  });
});

describe("fichiers de mod", () => {
  test("modFileLimit : fichiers lus, textures, __MACOSX ignoré", () => {
    expect(modFileLimit("mod.json")).toBeGreaterThan(0);
    expect(modFileLimit("monmod/textures/rubis.png")).toBeGreaterThan(0);
    expect(modFileLimit("monmod\\textures\\rubis.png")).toBeGreaterThan(0);
    expect(modFileLimit("monmod/LISEZMOI.md")).toBeNull();
    expect(modFileLimit("monmod/textures/rubis.jpg")).toBeNull();
    expect(modFileLimit("__MACOSX/monmod/mod.json")).toBeNull();
    expect(modFileLimit("monmod/__MACOSX/textures/a.png")).toBeNull();
  });

  test("decodeModFile : texte UTF-8 (BOM retiré), PNG en base64, texte invalide refusé", () => {
    expect(decodeModFile("mod.json", new TextEncoder().encode("é"))).toBe("é");
    expect(decodeModFile("mod.json", Uint8Array.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]))).toBe("{}");
    expect(decodeModFile("textures/a.png", Uint8Array.from([1, 2, 3]))).toBe("AQID");
    expect(() => decodeModFile("mod.json", Uint8Array.from([0xff, 0xfe, 0x00]))).toThrow(/UTF-8/);
  });

  test("une archive sans aucun fichier de mod est refusée avec un message clair", async () => {
    await expect(readModZip(makeZip([{ name: "photo.jpg", data: "x" }]))).rejects.toThrow(/aucun fichier de mod/);
  });
});

describe("installation depuis un zip", () => {
  const manager = () => new ModManager(new MemoryModStorage(), { createWorker: fakeWorkers(evalModule).createWorker });

  test.each([
    ["avec dossier racine, compressé", exampleZip("example/", 8)],
    ["avec dossier racine, stocké", exampleZip("example/", 0)],
    ["sans dossier racine", exampleZip("", 8)],
  ])("le mod exemple s'installe depuis un zip %s", async (_label, zip) => {
    const m = manager();
    const r = await m.install(await readModZip(zip));
    expect(r.ok).toBe(true);
    const entry = m.list().find((x) => x.id === "exemple");
    expect(entry).toMatchObject({ scripted: true });
    // mêmes octets qu'un import de dossier : le hash (donc la compatibilité multijoueur) est identique
    const folder = manager();
    const { exampleModFiles } = await import("./helpers/example");
    await folder.install(exampleModFiles());
    const hashOf = async (mm: ModManager) => {
      await mm.setEnabled("exemple", true);
      return (await mm.prepare()).refs[0]!.hash;
    };
    expect(await hashOf(m)).toBe(await hashOf(folder));
  });

  test("zip avec mod.json absent → l'installation échoue proprement", async () => {
    const m = manager();
    const r = await m.install(await readModZip(makeZip([{ name: "x/blocks.json", data: '{"blocks":[]}' }])));
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toMatch(/mod\.json/);
  });

  test("zip de mod invalide (JSON cassé) : erreur du paquet, pas de plantage", async () => {
    const m = manager();
    const r = await m.install(await readModZip(makeZip([{ name: "mod.json", data: "{pas du json" }])));
    expect(r).toMatchObject({ ok: false });
  });
});
