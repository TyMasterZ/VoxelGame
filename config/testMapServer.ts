import { mkdirSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { Plugin } from "vite";
import { parseTestMap, parseZone } from "../src/world/testMap";
import { MapFiles } from "./mapFiles";

const PATHS = { official: "src/world/testMap.json", draft: "local/carte.json", base: "local/base.json" };
const STATE_FILE = "sim/out/editeur.json";
const MAX_BODY = 32 * 1024 * 1024;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((done, fail) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY) parts.push(c);
    });
    req.on("error", fail);
    req.on("end", () => {
      try {
        if (size > MAX_BODY) throw new Error("Carte trop volumineuse");
        done(JSON.parse(Buffer.concat(parts).toString("utf8")));
      } catch (e) {
        fail(e);
      }
    });
  });
}

/**
 * Éditeur de carte (dev uniquement). Il travaille sur un brouillon local (`local/`, hors de git) ; la carte officielle
 * `src/world/testMap.json` ne change que par `POST /__carte/valider`, demandé par le joueur. La page est prévenue quand l'un des deux
 * fichiers change (Claude, git pull). La sélection en cours va dans `sim/out/editeur.json`. Réservé à la machine locale, comme
 * `/__perf` ; le type `application/json` exigé empêche un autre site ouvert dans le navigateur d'écrire ici.
 */
export function testMapServer(): Plugin {
  const files = new MapFiles(PATHS);
  const watched = [PATHS.official, PATHS.draft].map((p) => resolve(p).replaceAll("\\", "/").toLowerCase());
  return {
    name: "agaf-carte",
    apply: "serve",
    hotUpdate({ file }) {
      if (!watched.includes(file.toLowerCase())) return;
      if (this.environment.name === "client") this.environment.hot.send({ type: "custom", event: "agaf:carte", data: {} });
      return []; // pas de rechargement : une partie en cours ne doit pas être coupée à chaque bloc posé
    },
    configureServer(server) {
      const reply = (res: ServerResponse, status: number, body: unknown) => {
        res.statusCode = status;
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Cache-Control", "no-store");
        res.end(JSON.stringify(body));
      };
      server.middlewares.use("/__carte", (req, res) => {
        const handle = async () => {
          if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "")) return reply(res, 403, { error: "Réservé à la machine locale" });
          if (req.method === "GET") return reply(res, 200, files.read());
          if (req.method !== "POST" || !req.headers["content-type"]?.startsWith("application/json")) return reply(res, 405, { error: "Requête refusée" });
          const body = (await readBody(req)) as { rev?: unknown; map?: unknown; zone?: unknown };
          if (req.url?.startsWith("/etat")) {
            mkdirSync("sim/out", { recursive: true });
            writeFileSync(STATE_FILE, JSON.stringify(body, null, 1).slice(0, 10_000));
            return reply(res, 200, {});
          }
          const done = req.url?.startsWith("/valider") ? files.validate(body.rev, body.zone ? parseZone(body.zone) : null) : files.save(body.rev, parseTestMap(body.map));
          // La carte a changé depuis la dernière lecture de la page : elle doit d'abord fusionner.
          return done ? reply(res, 200, done) : reply(res, 409, { error: "La carte vient de changer : réessayez" });
        };
        handle().catch((e) => reply(res, 422, { error: message(e) }));
      });
    },
  };
}
