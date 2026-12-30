/**
 * The web console: the same bots, conversations, messages and actions as in the terminal.
 * It listens on this computer only, and answers only to pages opened with its
 * secret link, since other programs and websites could reach the port too.
 */
import { timingSafeEqual } from "node:crypto";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { ago, describe } from "../src/bot.ts";
import { MAC } from "../src/platform.ts";
import { actionsFor, type Action, type Confirmation } from "./actions.ts";
import { viewBots, type SessionView } from "./bots.ts";
import { accountPlan, type PlanView } from "./plan.ts";
import { botStatus, chatsOf, NO_CURRENT, rowId, rowsOf, sessionStatus, usageText, type Row } from "./rows.ts";
import { COMPACTED, NO_TRANSCRIPT, noAnswer, readTranscript } from "./transcript.ts";

export interface Web {
  /** Holds the secret, so whoever has it controls the bots. */
  url: string;
  stop(): void;
}

const FILES = { "/": "index.html", "/style.css": "style.css", "/app.js": "app.js" };

const HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

const same = (a: Confirmation | null, b: Confirmation | null | undefined) => a?.question === b?.question && a?.detail === b?.detail;

export function serveWeb(
  view: typeof viewBots = viewBots,
  actions: (row: Row) => Action[] = actionsFor,
  read: typeof readTranscript = readTranscript,
  /** How much of the account is used. Left out unless given, because looking it up starts Claude Code. */
  plan: () => PlanView | null = () => null,
): Web {
  const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const allowed = (request: Request) => {
    const given = Buffer.from(request.headers.get("x-secret") ?? "");
    return given.length === secret.length && timingSafeEqual(given, Buffer.from(secret));
  };
  const json = (body: object, status = 200) => Response.json(body, { status, headers: HEADERS });

  /** A chat has its own buttons, so its conversations do not repeat them. */
  const describeRow = (row: Row, wholeChat = false) => ({
    row: rowId(row),
    actions: actions(row)
      .filter((action) => !!action.wholeChat === wholeChat)
      .map(({ id, label, hint, main, confirm }) => ({ id, label, hint, main, confirm })),
  });

  async function list(): Promise<object> {
    const bots = await view();
    return {
      noCurrent: NO_CURRENT,
      plan: plan(),
      bots: bots.map((bot) => {
        const session = (session: SessionView) => ({
          ...describeRow({ bot, session }),
          // There is nothing to read before Claude has opened it.
          readable: session.id !== null,
          title: session.title,
          status: sessionStatus(session),
          usage: usageText(session.usage),
          busy: session.answering || session.waiting > 0,
          time: session.updatedAt === null ? "" : ago(session.updatedAt),
        });
        return {
          ...describeRow({ bot, session: null }),
          name: bot.name,
          username: bot.username,
          state: bot.state,
          status: botStatus(bot),
          usage: usageText(bot.usage),
          chats: chatsOf(bot).map(({ key, name, model, fast, current, past }) => ({
            ...describeRow({ bot, session: current ?? past[0]! }, true),
            key, name, model, fast,
            current: current && session(current),
            past: past.map(session),
          })),
        };
      }),
    };
  }

  /** Reads only conversations from the list, not everything else that Claude Code keeps. */
  async function messages(wanted: string | null): Promise<Response> {
    const session = rowsOf(await view()).find((row) => rowId(row) === wanted)?.session;
    if (!session?.id) return json({ message: "这段对话已经不在了。" }, 404);
    const turns = await read(session.id);
    return json({
      title: session.title,
      about: [`聊天：${session.chat}`, sessionStatus(session), usageText(session.usage)].filter(Boolean).join(" · "),
      problem: turns ? "" : NO_TRANSCRIPT,
      turns: (turns ?? []).map(({ compacted, ...turn }, index, all) => {
        const running = !turn.answer && session.answering && index === all.length - 1;
        return { ...turn, running, missing: turn.answer ? "" : noAnswer(running), note: compacted ? COMPACTED : "" };
      }),
    });
  }

  async function act(request: Request): Promise<Response> {
    const wanted = (await request.json()) as { row: string; action: string; confirm: Confirmation | null };
    const row = rowsOf(await view()).find((row) => rowId(row) === wanted.row);
    const action = row && actions(row).find((action) => action.id === wanted.action);
    if (!action) return json({ message: "状态刚刚变了，请看看最新的列表再试。" }, 409);
    // The page may be a moment behind, so ask again if there is now something else to agree to.
    if (action.confirm && !same(action.confirm, wanted.confirm)) return json({ confirm: action.confirm }, 409);
    try {
      return json({ message: await action.run() });
    } catch (error) {
      return json({ message: describe(error) }, 500);
    }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // In seconds. Stopping a bot or deleting a conversation waits for an answer to end.
    idleTimeout: 60,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      const file = FILES[pathname as keyof typeof FILES];
      if (file && request.method === "GET") return new Response(Bun.file(join(import.meta.dir, "web", file)), { headers: HEADERS });
      if (!pathname.startsWith("/api/")) return json({ message: "Not found" }, 404);
      if (!allowed(request)) return json({ message: "Not allowed" }, 401);
      if (pathname === "/api/bots" && request.method === "GET") return json(await list());
      if (pathname === "/api/messages" && request.method === "GET") return messages(searchParams.get("row"));
      if (pathname === "/api/act" && request.method === "POST") return act(request);
      return json({ message: "Not found" }, 404);
    },
    error: (error) => json({ message: describe(error) }, 500),
  });
  // Browsers do not send the part after # to any server.
  return { url: `http://127.0.0.1:${server.port}/#${secret}`, stop: () => void server.stop(true) };
}

/**
 * Opens the console in the browser on a Mac. A Linux computer is often reached over SSH, and
 * its other users could read the private link in the list of processes. Returns whether it did.
 */
export function openInBrowser(url: string): boolean {
  if (!MAC) return false;
  Bun.spawn(["/usr/bin/open", url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  return true;
}

/** The command that makes the console reachable from the computer someone is connected from. */
export function tunnelCommand(url: string): string {
  const { port } = new URL(url);
  return `ssh -N -L ${port}:127.0.0.1:${port} ${userInfo().username}@${hostname()}`;
}

if (import.meta.main) {
  const { url } = serveWeb(undefined, undefined, undefined, accountPlan);
  if (openInBrowser(url)) console.log(`The web console is open in your browser. If not, open this private link:\n\n  ${url}\n`);
  else {
    console.log(`Open this private link in your browser:\n\n  ${url}\n`);
    console.log(`If you are connected over SSH, first run this on your own computer and leave it running:\n\n  ${tunnelCommand(url)}\n`);
  }
  console.log("Press Ctrl+C to close it. The bots keep running.");
}
