import { chmodSync, rmSync } from "node:fs";
import type { Activity } from "./runner.ts";

/**
 * How the console talks to a running bot: HTTP over a Unix socket in the bot's
 * private data folder, so nothing on the network can reach it.
 */
export interface BotStatus {
  /** False while the bot is still connecting to Telegram. */
  online: boolean;
  /** The bot's process, by which the console finds what it uses. */
  pid: number;
  startedAt: number;
  /** The model of chats that have not chosen their own, if the config file names one. */
  model: string | null;
  activity: Activity[];
}

export interface ControlHandlers {
  status(): BotStatus;
  /** Stops the current answer of a chat and drops its waiting messages. */
  stop(key: string): void;
  /** Does the same, and makes the chat's next message start a new conversation. */
  end(key: string, sessionId: string): void;
  /** Makes a past session current again, which stops the chat's answer. Returns false when there is no such session. */
  resume(key: string, sessionId: string): boolean;
  /** Turns fast mode of a chat on or off, and switches its model if one is given. */
  fast(key: string, on: boolean, model?: string): void;
  /** Deletes a session and its files for good. Returns false when there is no such session. */
  remove(key: string, sessionId: string): Promise<boolean>;
  shutdown(): void;
}

export function serveControl(socket: string, handlers: ControlHandlers): { stop(): void } {
  // A bot that crashed leaves its socket behind. The caller has checked that nobody answers on it.
  rmSync(socket, { force: true });
  const server = Bun.serve({
    unix: socket,
    // In seconds. Deleting a session can wait for an answer to end.
    idleTimeout: 30,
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
      "/resume": {
        POST: async (request) => {
          const { key, sessionId } = (await request.json()) as { key: string; sessionId: string };
          return new Response(null, { status: handlers.resume(key, sessionId) ? 200 : 404 });
        },
      },
      "/fast": {
        POST: async (request) => {
          const { key, on, model } = (await request.json()) as { key: string; on: boolean; model?: string };
          handlers.fast(key, on, model);
          return new Response();
        },
      },
      "/remove": {
        POST: async (request) => {
          const { key, sessionId } = (await request.json()) as { key: string; sessionId: string };
          try {
            return new Response(null, { status: (await handlers.remove(key, sessionId)) ? 200 : 404 });
          } catch (error) {
            console.error("Could not delete a session:", error instanceof Error ? error.message : error);
            return new Response(null, { status: 500 });
          }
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

async function call(socket: string, path: string, body?: object, timeout = 2000): Promise<Response | null> {
  try {
    const response = await fetch(`http://bot${path}`, {
      unix: socket,
      signal: AbortSignal.timeout(timeout),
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
export const resumeSession = async (socket: string, key: string, sessionId: string) =>
  (await call(socket, "/resume", { key, sessionId })) !== null;
export const setFast = async (socket: string, key: string, on: boolean, model?: string) =>
  (await call(socket, "/fast", { key, on, model })) !== null;
// Slower, because an answer in progress has to end first.
export const removeSession = async (socket: string, key: string, sessionId: string) =>
  (await call(socket, "/remove", { key, sessionId }, 20_000)) !== null;
export const requestShutdown = async (socket: string) => (await call(socket, "/shutdown", {})) !== null;
