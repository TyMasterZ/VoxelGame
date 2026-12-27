import { appendFileSync, mkdirSync, statSync } from "node:fs";
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";
import { buildCsp } from "./config/csp";
import { testMapServer } from "./config/testMapServer";

export default defineConfig(({ mode }) => ({
  server: { host: true },
  // Vitest et le serveur de dev ne doivent pas partager le cache d'optimisation : sinon les tests échouent (« reading 'config' »).
  cacheDir: process.env.VITEST ? "node_modules/.vite-vitest" : "node_modules/.vite",
  plugins: [
    testMapServer(),
    {
      // Diagnostic (dev uniquement) : la page envoie ses mesures de performance à /__perf, écrites dans sim/out/perf.log.
      // Réservé à la machine locale (le serveur écoute aussi sur le réseau) et borné en taille.
      name: "agaf-perf-log",
      apply: "serve",
      configureServer(server) {
        const file = "sim/out/perf.log";
        const MAX_LOG = 5 * 1024 * 1024;
        server.middlewares.use("/__perf", (req, res) => {
          const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
          if (req.method !== "POST" || !local) {
            res.statusCode = local ? 405 : 403;
            res.end();
            return;
          }
          let body = "";
          req.on("data", (c: Buffer) => {
            if (body.length < 64 * 1024) body += c.toString("utf8");
          });
          req.on("end", () => {
            try {
              mkdirSync("sim/out", { recursive: true });
              let size = 0;
              try {
                size = statSync(file).size;
              } catch {
                /* fichier pas encore créé */
              }
              if (size < MAX_LOG) appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...(JSON.parse(body) as object) }) + "\n");
            } catch {
              /* corps invalide : ignoré */
            }
            res.statusCode = 204;
            res.end();
          });
        });
      },
    },
    {
      // La CSP n'est posée que sur les builds : le serveur de développement (HMR, scripts en ligne) ne la supporte pas.
      name: "agaf-csp",
      apply: "build",
      transformIndexHtml: () => [
        {
          tag: "meta",
          attrs: { "http-equiv": "Content-Security-Policy", content: buildCsp(loadEnv(mode, process.cwd(), "VITE_")) },
          injectTo: "head-prepend",
        },
      ],
    },
  ],
  test: { include: ["tests/**/*.test.ts"] },
}));
