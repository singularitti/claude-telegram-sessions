import { chmodSync, rmSync } from "node:fs";
import type { Activity } from "./runner.ts";

/**
 * How the console talks to a running bot: HTTP over a Unix socket in the bot's
 * private data folder, so nothing on the network can reach it.
 */
export interface BotStatus {
  /** False while the bot is still connecting to Telegram. */
  online: boolean;
  startedAt: number;
  activity: Activity[];
}

export interface ControlHandlers {
  status(): BotStatus;
  /** Stops the current answer of a chat and drops its waiting messages. */
  stop(key: string): void;
  /** Does the same, and makes the chat's next message start a new conversation. */
  end(key: string, sessionId: string): void;
  shutdown(): void;
}

export function serveControl(socket: string, handlers: ControlHandlers): { stop(): void } {
  // A bot that crashed leaves its socket behind. The caller has checked that nobody answers on it.
  rmSync(socket, { force: true });
  const server = Bun.serve({
    unix: socket,
    routes: {
      "/status": { GET: () => Response.json(handlers.status()) },
      "/stop": {
        POST: async (request) => {
          const { key } = (await request.json()) as { key: string };
          handlers.stop(key);
          return new Response();
        },
      },
      "/end": {
        POST: async (request) => {
          const { key, sessionId } = (await request.json()) as { key: string; sessionId: string };
          handlers.end(key, sessionId);
          return new Response();
        },
      },
      "/shutdown": {
        POST: () => {
          // Answers first, because shutting down ends this server.
          setTimeout(handlers.shutdown, 50);
          return new Response();
        },
      },
    },
    fetch: () => new Response(null, { status: 404 }),
  });
  chmodSync(socket, 0o600);
  return {
    stop() {
      void server.stop(true);
      rmSync(socket, { force: true });
    },
  };
}

async function call(socket: string, path: string, body?: object): Promise<Response | null> {
  try {
    const response = await fetch(`http://bot${path}`, {
      unix: socket,
      signal: AbortSignal.timeout(2000),
      ...(body && { method: "POST", body: JSON.stringify(body) }),
    });
    return response.ok ? response : null;
  } catch {
    return null;
  }
}

/** Null when the bot is not running. */
export async function getStatus(socket: string): Promise<BotStatus | null> {
  const response = await call(socket, "/status");
  return response && ((await response.json()) as BotStatus);
}

export const stopAnswer = async (socket: string, key: string) => (await call(socket, "/stop", { key })) !== null;
export const endSession = async (socket: string, key: string, sessionId: string) =>
  (await call(socket, "/end", { key, sessionId })) !== null;
export const requestShutdown = async (socket: string) => (await call(socket, "/shutdown", {})) !== null;
