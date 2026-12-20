/** Messages entre le jeu (thread principal) et le Worker d'un mod scripté. */
export type ToWorker =
  | { t: "load"; modId: string; source: string }
  | { t: "attach"; isHost: boolean }
  | { t: "event"; name: string; payload: Record<string, unknown> }
  | { t: "command"; callId: number; name: string; args: string[]; player: { id: number; name: string } }
  | { t: "reply"; callId: number; ok: boolean; value?: unknown; error?: string }
  /** Sonde de vie : un Worker bloqué dans une boucle infinie ne répond jamais. */
  | { t: "ping"; id: number };

export type FromWorker =
  | { t: "ready"; blocks: unknown[]; commands: { name: string; help: string }[] }
  | { t: "fatal"; error: string }
  | { t: "subscribe"; event: string }
  | { t: "request"; callId: number; method: string; args: unknown[] }
  | { t: "hud"; id: string; text: string | null }
  | { t: "say"; text: string }
  | { t: "log"; text: string }
  | { t: "error"; where: string; error: string }
  | { t: "commandDone"; callId: number; error?: string }
  | { t: "pong"; id: number };
