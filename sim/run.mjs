// Scénarios de simulation à 2 joueurs (A hôte sur net_a, B client sur net_b).
// Usage : node sim/run.mjs   (après `npm run sim:up`)
import { execFileSync } from "node:child_process";

const PROJECT = "agaf-sim";
const container = (p) => `${PROJECT}-player_${p}-1`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function docker(...args) {
  return execFileSync("docker", args, { encoding: "utf8" });
}

function agent(p, cmd, payload = {}) {
  const out = execFileSync("docker", ["exec", "-i", container(p), "node", "/opt/agent/sim/cli.mjs", cmd], {
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
  const r = JSON.parse(out);
  if (!r.ok) throw new Error(`${p}.${cmd} : ${r.error}`);
  return r.result;
}
const ev = (p, expr) => agent(p, "eval", { expr });

async function waitFor(label, p, expr, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      last = await ev(p, expr);
      if (last) return last;
    } catch (e) {
      last = String(e.message);
    }
    await sleep(250);
  }
  throw new Error(`délai dépassé : ${label} (dernier résultat : ${JSON.stringify(last)})`);
}

const results = [];
async function step(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ok   ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    results.push({ name, ok: false, error: e.message });
    console.log(`  FAIL ${name}\n       ${e.message}`);
    throw e;
  }
}

const blockAt = (x, y, z) => `window.__agaf.world.getBlock(${x},${y},${z})`;
const surface = (x, z) =>
  `(() => { const w = window.__agaf.world; for (let y = 63; y >= -256; y--) if (w.registry.get(w.getBlock(${x},y,${z})).solid) return y + 1; return 0; })()`;

async function main() {
  // Relançable après un échec survenu pendant la coupure réseau de B.
  try {
    docker("network", "connect", "--ip", "172.30.2.10", PROJECT + "_net_b", container("b"));
    docker("exec", container("b"), "ip", "route", "replace", "172.30.0.0/16", "via", "172.30.2.254");
  } catch {}
  let hostCode;
  let bx, by, bz, tx, tz;

  console.log("Simulation AGAF : A (172.30.1.10) héberge, B (172.30.2.10) rejoint, via le routeur");
  try {
    await step("réseau : A et B ne se voient qu'à travers le routeur", async () => {
      docker("exec", container("a"), "ping", "-c", "1", "-W", "3", "172.30.2.10");
      docker("exec", container("b"), "ping", "-c", "1", "-W", "3", "172.30.1.10");
      docker("exec", container("a"), "ping", "-c", "1", "-W", "3", "172.30.3.10");
      const route = docker("exec", container("a"), "ip", "route", "get", "172.30.2.10");
      if (!route.includes("via 172.30.1.254")) throw new Error(`route inattendue : ${route}`);
    });

    await step("A héberge une partie et obtient un code de salle", async () => {
      agent("a", "open", { query: "?autostart=host&name=Alice&seed=7" });
      hostCode = await waitFor("code de salle", "a", "window.__agaf && window.__agaf.roomCode");
      if (!/^[A-Z2-9]{6}$/.test(hostCode)) throw new Error(`code invalide : ${hostCode}`);
    });

    await step("B rejoint la partie par le code, à travers le routeur", async () => {
      agent("b", "open", { query: `?autostart=join&code=${hostCode}&name=Bob` });
      await waitFor("B en partie", "b", "window.__agaf && window.__agaf.session.mode === 'client'", 30000);
      await waitFor("A voit B", "a", "window.__agaf.session.remotes.size === 1");
      await waitFor("B voit A", "b", "window.__agaf.session.remotes.size === 1");
      const same = await ev("b", "window.__agaf.seed");
      if (same !== 7) throw new Error(`seed inattendue chez B : ${same}`);
    });

    await step("B pose un bloc, A le voit", async () => {
      // Le monde est borné et le joueur apparaît au centre : on travaille autour du point d'apparition (portée de pose).
      const sp = await ev("b", "window.__agaf.game.spawn");
      bx = Math.floor(sp[0]) + 2; bz = Math.floor(sp[2]) + 1;
      by = await ev("b", surface(bx, bz));
      await ev("b", `(() => { const a = window.__agaf; a.world.setBlock(${bx},${by},${bz},1); a.game.onEdit(${bx},${by},${bz},1); return true; })()`);
      await waitFor("bloc posé chez A", "a", `${blockAt(bx, by, bz)} === 1`);
    });

    await step("A casse un bloc, B le voit", async () => {
      await ev("a", `(() => { const a = window.__agaf; a.world.setBlock(${bx},${by},${bz},0); a.game.onEdit(${bx},${by},${bz},0); return true; })()`);
      await waitFor("bloc cassé chez B", "b", `${blockAt(bx, by, bz)} === 0`);
    });

    await step("les positions des joueurs se synchronisent", async () => {
      const sp = await ev("a", "window.__agaf.game.spawn");
      tx = Math.floor(sp[0]) + 4.5; tz = Math.floor(sp[2]) + 3.5;
      await ev("a", `window.__agaf.game.player.setPosition(${tx}, ${by + 5}, ${tz})`);
      await waitFor(
        "B voit A bouger",
        "b",
        `(() => { const r = [...window.__agaf.session.remotes.values()][0]; return r && Math.abs(r.shown.x - ${tx}) < 0.3 && Math.abs(r.shown.z - ${tz}) < 0.3; })()`,
      );
    });

    await step("coupure réseau de B : l'hôte le retire", async () => {
      docker("network", "disconnect", `${PROJECT}_net_b`, container("b"));
      await waitFor("A retire B", "a", "window.__agaf.session.remotes.size === 0", 90000);
    });

    await step("reconnexion de B : il rejoint à nouveau et retrouve l'état du monde", async () => {
      docker("network", "connect", "--ip", "172.30.2.10", `${PROJECT}_net_b`, container("b"));
      agent("b", "open", { query: `?autostart=join&code=${hostCode}&name=Bob` });
      // la route vers les autres sous-réseaux est perdue avec l'interface : on la remet
      docker("exec", container("b"), "ip", "route", "replace", "172.30.0.0/16", "via", "172.30.2.254");
      agent("b", "open", { query: `?autostart=join&code=${hostCode}&name=Bob` });
      await waitFor("B de retour en partie", "b", "window.__agaf && window.__agaf.session.mode === 'client'", 30000);
      await waitFor("A revoit B", "a", "window.__agaf.session.remotes.size === 1");
      const seed = await ev("b", "window.__agaf.seed");
      if (seed !== 7) throw new Error(`seed inattendue : ${seed}`);
    });

    await step("fermeture de l'hôte : B est prévenu", async () => {
      // l'hôte laisse une trace dans le monde et force l'écriture de sa sauvegarde avant de partir
      await ev("a", "(async () => { const a = window.__agaf; a.world.setBlock(7, 40, 7, 1); a.game.onEdit(7, 40, 7, 1); await a.saver.flush(); return true; })()");
      agent("a", "open", { query: "?" }); // quitte la partie, ferme la salle
      await waitFor(
        "B averti",
        "b",
        "sessionStorage.getItem('agaf.msg') !== null || document.body.innerText.includes('fermée')",
        60000,
      );
    });

    await step("l'hôte reprend sa partie sauvegardée : un client retrouve le monde", async () => {
      agent("a", "open", { query: "?autostart=host-continue&name=Alice" });
      const code = await waitFor("nouveau code de salle", "a", "window.__agaf && window.__agaf.roomCode");
      if (await ev("a", "window.__agaf.world.getBlock(7, 40, 7)") !== 1) throw new Error("le bloc sauvegardé manque chez l'hôte relancé");
      agent("b", "open", { query: `?autostart=join&code=${code}&name=Bob` });
      await waitFor("B en partie", "b", "window.__agaf && window.__agaf.session.mode === 'client'", 30000);
      await waitFor("B voit le bloc sauvegardé", "b", "window.__agaf.world.getBlock(7, 40, 7) === 1");
      const seed = await ev("b", "window.__agaf.seed");
      if (seed !== 7) throw new Error(`seed inattendue : ${seed}`);
    });
  } catch {
    // le détail est déjà affiché ; on garde les journaux pour le diagnostic
    for (const p of ["a", "b"]) {
      try {
        console.log(`--- journal ${p} ---\n` + agent(p, "logs").slice(-25).join("\n"));
      } catch {}
    }
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(failed === 0 ? `\nTout est passé (${results.length} étapes).` : `\n${failed} échec(s).`);
  process.exit(failed === 0 && results.length === 10 ? 0 : 1);
}

main();
