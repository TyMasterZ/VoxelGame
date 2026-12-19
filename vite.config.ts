import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";
import { buildCsp } from "./config/csp";

export default defineConfig(({ mode }) => ({
  server: { host: true },
  plugins: [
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
