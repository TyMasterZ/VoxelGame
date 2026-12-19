/// Point d'entrée du Worker d'un mod scripté (jamais importé directement : voir workerFactory.ts).
import { createSandbox } from "./sandboxCore";
import type { FromWorker, ToWorker } from "./messages";

const ctx = self as unknown as {
  postMessage(m: unknown): void;
  onmessage: ((e: { data: unknown }) => void) | null;
};

// Réduit la surface d'attaque : un mod n'a pas à parler au réseau ni à écrire sur le disque.
// Ce n'est PAS une frontière de sécurité complète (ex. import() d'une URL distante reste
// possible sans en-tête CSP) : n'activer que des mods de confiance.
const BLOCKED = [
  "fetch", "XMLHttpRequest", "WebSocket", "WebSocketStream", "EventSource", "WebTransport",
  "importScripts", "indexedDB", "caches", "BroadcastChannel", "SharedWorker", "Worker", "RTCPeerConnection",
];
for (const name of BLOCKED) {
  try {
    Object.defineProperty(self, name, { value: undefined, writable: false, configurable: false });
  } catch {
    /* déjà non configurable : ignoré */
  }
}

async function loadModule(source: string) {
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  try {
    return await import(/* @vite-ignore */ url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

const sandbox = createSandbox((m: FromWorker) => ctx.postMessage(m), loadModule);
ctx.onmessage = (e) => sandbox.receive(e.data as ToWorker);
