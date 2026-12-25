import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import type { BotConfig, Context } from "grammy";
import type { Update } from "grammy/types";
import { createBot } from "../src/bot.ts";
import { SessionMissingError, TurnError, type TurnRequest } from "../src/claude.ts";
import { parseConfig } from "../src/config.ts";
import { MemoryFiles } from "../src/memory.ts";
import { Runner } from "../src/runner.ts";
import { Store } from "../src/store.ts";

const OWNER = 1;
const FRIEND = 2;
const STRANGER = 3;
const GROUP = -100;
const BOT = { id: 99, is_bot: true, first_name: "Bot", username: "test_bot" } as NonNullable<BotConfig<Context>["botInfo"]>;

const config = parseConfig(`token = "99:abc"\nowners = [${OWNER}]\n[[groups]]\nid = ${GROUP}\n`);
const models = [
  { value: "default", displayName: "Default", description: "" },
  { value: "sonnet", displayName: "Sonnet", description: "", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
] as ModelInfo[];

let root: string;
let memory: MemoryFiles;
let deleted: string[];
let onDelete: () => void;
let store: Store;
let bot: ReturnType<typeof createBot>;
let turns: TurnRequest[];
let sent: { method: string; payload: any }[];
let respond: (turn: TurnRequest) => Promise<string>;
let updateId = 0;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "chats-"));
  memory = new MemoryFiles(root);
  deleted = [];
  onDelete = () => {};
  store = new Store(":memory:");
  turns = [];
  sent = [];
  respond = async () => "ok";
  const runner = new Runner(
    store,
    memory,
    async (turn) => {
      turns.push(turn);
      const n = turns.length;
      const result = respond(turn);
      if (!turn.sessionId) turn.onSession(`s${n}`);
      return result;
    },
    config,
  );
  bot = createBot({
    config,
    store,
    memory,
    runner,
    deleteTranscript: async (id) => {
      onDelete();
      deleted.push(id);
    },
    listModels: async () => models, botConfig: { botInfo: BOT } });
  bot.api.config.use(async (_prev, method, payload) => {
    if (method !== "sendChatAction") sent.push({ method, payload });
    return { ok: true, result: { message_id: 1000 + sent.length } } as any;
  });
});

afterEach(() => {
  store.close();
  rmSync(root, { recursive: true });
});

const chatOf = (id: number) => (id < 0 ? { id, type: "supergroup", title: "G" } : { id, type: "private", first_name: "U" });

async function say(from: number, chat: number, text: string, extra: object = {}): Promise<void> {
  const command = /^\/\w+(@\w+)?/.exec(text)?.[0];
  await bot.handleUpdate({
    update_id: ++updateId,
    message: {
      message_id: updateId,
      date: 1,
      chat: chatOf(chat),
      from: { id: from, is_bot: false, first_name: `User${from}` },
      text,
      ...(command && { entities: [{ type: "bot_command", offset: 0, length: command.length }] }),
      ...extra,
    },
  } as Update);
  await Bun.sleep(5);
}

async function press(from: number, chat: number, data: string): Promise<void> {
  await bot.handleUpdate({
    update_id: ++updateId,
    callback_query: {
      id: "c",
      chat_instance: "x",
      from: { id: from, is_bot: false, first_name: "U" },
      data,
      message: { message_id: 5, date: 1, chat: chatOf(chat), from: BOT, text: "menu" },
    },
  } as Update);
  await Bun.sleep(5);
}

const lastText = () => sent.at(-1)?.payload.text as string;

test("continues the same session, and /clear starts another", async () => {
  await say(OWNER, OWNER, "one");
  await say(OWNER, OWNER, "two");
  await say(OWNER, OWNER, "/clear");
  await say(OWNER, OWNER, "three");
  expect(turns.map((t) => t.sessionId)).toEqual([null, "s1", null]);
});

test("/resume only reaches this chat's sessions", async () => {
  await say(OWNER, OWNER, "private topic");
  await say(OWNER, GROUP, "@test_bot group topic");
  await press(OWNER, GROUP, "r:s1");
  expect(store.chat(String(GROUP)).sessionId).toBe("s2");
  await say(OWNER, OWNER, "/new");
  await press(OWNER, OWNER, "r:s1");
  expect(store.chat(String(OWNER)).sessionId).toBe("s1");
});

test("model and effort apply to the next turn of that chat only", async () => {
  await press(OWNER, OWNER, "m:sonnet");
  await say(OWNER, OWNER, "/effort high");
  await say(OWNER, OWNER, "hi");
  await say(OWNER, GROUP, "@test_bot hi");
  expect(turns.map((t) => [t.model, t.effort])).toEqual([["sonnet", "high"], [undefined, undefined]]);
  await say(OWNER, OWNER, "/model nonsense");
  expect(store.chat(String(OWNER)).model).toBe("sonnet");
});

test("remembers chat names for the console, but not those of strangers", async () => {
  await say(OWNER, OWNER, "hi");
  await say(FRIEND, GROUP, "just chatting");
  await say(STRANGER, STRANGER, "hi");
  expect([OWNER, GROUP, STRANGER].map((id) => store.name(String(id)))).toEqual(["U", "G", null]);
});

test("ignores strangers and unknown groups", async () => {
  await say(STRANGER, STRANGER, "hi");
  await say(STRANGER, STRANGER, "/new");
  await say(OWNER, -555, "@test_bot hi");
  await say(FRIEND, GROUP, "@test_bot hi", { sender_chat: { id: -7, type: "channel", title: "C" } });
  expect(turns).toEqual([]);
  expect(sent).toEqual([]);
});

test("group members can talk but not change the conversation", async () => {
  await say(FRIEND, GROUP, "@test_bot hello");
  expect(turns[0]!.prompt).toBe("[User2] hello");
  await say(FRIEND, GROUP, "/clear@test_bot");
  await say(FRIEND, GROUP, "/model sonnet");
  await press(FRIEND, GROUP, "m:sonnet");
  expect(store.chat(String(GROUP))).toEqual({ sessionId: "s1", model: null, effort: null });
});

test("in a group, answers only mentions and replies to the bot", async () => {
  await say(FRIEND, GROUP, "just chatting");
  await say(FRIEND, GROUP, "@test_bot2 hi");
  expect(turns).toHaveLength(0);
  await say(FRIEND, GROUP, "go on", { reply_to_message: { message_id: 1, from: BOT, text: "earlier" } });
  await say(FRIEND, GROUP, "@test_bot explain", {
    reply_to_message: { message_id: 1, from: { id: OWNER, first_name: "Olive" }, text: "E = mc²" },
  });
  expect(turns[0]!.prompt).toBe("[User2] go on");
  expect(turns[1]!.prompt).toContain("E = mc²");
});

test("/stop gets through while Claude is answering", async () => {
  respond = (turn) =>
    new Promise((_, reject) => turn.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  await say(OWNER, OWNER, "long");
  await say(OWNER, OWNER, "queued");
  await say(OWNER, OWNER, "/stop");
  expect(turns).toHaveLength(1);
  expect(sent.map((s) => s.payload.text)).toEqual(["已停止。"]);
  respond = async () => "again";
  await say(OWNER, OWNER, "next");
  expect(turns[1]!.sessionId).toBe("s1");
  expect(lastText()).toBe("again");
});

test("a turn stopped by /new cannot bring its session back", async () => {
  let started!: TurnRequest;
  respond = (turn) => {
    started = turn;
    return new Promise((_, reject) => turn.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  };
  await say(OWNER, OWNER, "long");
  await say(OWNER, OWNER, "/new");
  started.onSession("late");
  expect(store.chat(String(OWNER)).sessionId).toBeNull();
});

test("starts over, and says so, when the transcript is gone", async () => {
  await say(OWNER, OWNER, "one");
  respond = async (turn) => {
    if (turn.sessionId) throw new SessionMissingError("gone");
    return "fresh";
  };
  await say(OWNER, OWNER, "two");
  expect(turns.at(-1)!.sessionId).toBeNull();
  expect(lastText()).toContain("已开始新对话");
  expect(lastText()).toContain("fresh");
});

test("reports a failure without its details", async () => {
  respond = async () => {
    throw new TurnError("rate_limit", "secret detail");
  };
  const log = console.error;
  console.error = () => {};
  await say(OWNER, OWNER, "hi");
  console.error = log;
  expect(lastText()).toBe("已达到 Claude 用量上限，请稍后再试。");
});

test("memory outlasts /new, and stays within its chat", async () => {
  respond = async (turn) => turn.memory.remember("likes  tea");
  await say(OWNER, OWNER, "remember that I like tea");
  await say(OWNER, OWNER, "/new");
  await say(OWNER, OWNER, "hi");
  await say(OWNER, GROUP, "@test_bot hi");
  expect(memory.notes(String(OWNER))).toEqual(["likes tea"]);
  await say(OWNER, OWNER, "/memory clear");
  expect(memory.notes(String(OWNER))).toEqual([]);
  expect(memory.notes(String(GROUP))).toEqual(["likes tea"]);
  await say(FRIEND, GROUP, "/memory clear");
  expect(memory.notes(String(GROUP))).toHaveLength(1);
});

test("/delete removes a conversation everywhere, and only with a manager's confirmation", async () => {
  await say(OWNER, GROUP, "@test_bot one");
  await say(OWNER, OWNER, "private");
  await press(FRIEND, GROUP, "d:s1");
  await press(OWNER, GROUP, "d:s2");
  await press(OWNER, GROUP, "d:cancel");
  await say(OWNER, GROUP, "/delete");
  expect(deleted).toEqual([]);
  await press(OWNER, GROUP, "d:s1");
  expect(deleted).toEqual(["s1"]);
  expect(store.sessions(String(GROUP))).toEqual([]);
  expect(store.chat(String(GROUP)).sessionId).toBeNull();
  expect(store.chat(String(OWNER)).sessionId).toBe("s2");
});

test("deleting everything waits for the running turn, and takes the memory too", async () => {
  await say(OWNER, OWNER, "one");
  memory.remember(String(OWNER), "note");
  await say(OWNER, OWNER, "/new");
  let ended = false;
  respond = (turn) =>
    new Promise((_, reject) =>
      turn.signal.addEventListener("abort", () =>
        setTimeout(() => {
          ended = true;
          reject(new Error("aborted"));
        }, 20),
      ),
    );
  onDelete = () => expect(ended).toBe(true);
  await say(OWNER, OWNER, "two");
  await press(OWNER, OWNER, "d:all");
  await Bun.sleep(40);
  expect(deleted.sort()).toEqual(["s1", "s2"]);
  expect(store.sessions(String(OWNER))).toEqual([]);
  expect(memory.notes(String(OWNER))).toEqual([]);
});

test("a conversation that could not be deleted stays listed", async () => {
  await say(OWNER, OWNER, "one");
  onDelete = () => {
    throw new Error("disk");
  };
  const log = console.error;
  console.error = () => {};
  await press(OWNER, OWNER, "d:s1");
  console.error = log;
  expect(store.sessions(String(OWNER))).toHaveLength(1);
  expect(lastText()).toBe("操作失败，请稍后再试。");
});
