import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { HttpError, type Bot, type BotConfig, type Context } from "grammy";
import type { Update } from "grammy/types";
import { createBot } from "../src/bot.ts";
import { REACTIONS, SessionMissingError, toReaction, TurnError, type TurnRequest } from "../src/claude.ts";
import { parseConfig } from "../src/config.ts";
import type { Speed } from "../src/fast.ts";
import { ChatFiles } from "../src/files.ts";
import { MemoryFiles } from "../src/memory.ts";
import { Runner } from "../src/runner.ts";
import { createRemoveSession, type RemoveSession } from "../src/remove.ts";
import type { Step } from "../src/steps.ts";
import { Store } from "../src/store.ts";
import { WorkFolders } from "../src/work.ts";

const OWNER = 1;
const FRIEND = 2;
const STRANGER = 3;
const GROUP = -100;
const BOT = { id: 99, is_bot: true, first_name: "Bot", username: "test_bot" } as NonNullable<BotConfig<Context>["botInfo"]>;

const config = parseConfig(`token = "99:abc"\nowners = [${OWNER}]\n[[groups]]\nid = ${GROUP}\n`);
const models = [
  { value: "default", displayName: "Default", description: "" },
  { value: "sonnet", displayName: "Sonnet", description: "", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
  { value: "quick", displayName: "Quick", description: "", supportsFastMode: true },
] as ModelInfo[];

let root: string;
let memory: MemoryFiles;
let files: ChatFiles;
let work: WorkFolders;
let deleted: string[];
let onDelete: () => void;
let store: Store;
let removeSession: RemoveSession;
let bot: Bot;
let settled: () => Promise<void>;
let turns: TurnRequest[];
let sent: { method: string; payload: any }[];
let respond: (turn: TurnRequest) => Promise<string>;
let updateId = 0;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "chats-")));
  work = new WorkFolders(join(root, "work"), join(root, "shell.sh"));
  memory = new MemoryFiles(root);
  files = new ChatFiles(join(root, "files"));
  deleted = [];
  onDelete = () => {};
  store = new Store(":memory:");
  turns = [];
  sent = [];
  respond = async () => "ok";
  const runner = new Runner(
    store,
    memory,
    files,
    work,
    async (turn) => {
      turns.push(turn);
      const n = turns.length;
      const result = respond(turn);
      turn.onSession(turn.sessionId ?? `s${n}`);
      return result;
    },
    config,
  );
  removeSession = createRemoveSession({
    store,
    files,
    work,
    stopAndWait: (key) => runner.stopAndWait(key),
    deleteTranscript: async (id) => {
      onDelete();
      deleted.push(id);
    },
  });
  ({ bot, settled } = createBot({
    config,
    store,
    memory,
    files,
    work,
    download: async (id) => {
      if (id === "broken") throw new Error("no");
      return new TextEncoder().encode(id);
    },
    runner,
    removeSession,
    listModels: async () => models,
    getUsage: async () => ({ subscription_type: "max", rate_limits_available: true, rate_limits: { five_hour: { utilization: 42, resets_at: null } } }),
    pace: { first: 20, silent: 60, every: 10 }, botConfig: { botInfo: BOT } }));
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
  expect(store.chat(String(GROUP))).toEqual({ sessionId: "s1", model: null, effort: null, fast: false, speed: null });
});

test("fast mode is asked for only where the owner turned it on", async () => {
  await say(OWNER, OWNER, "/fast on");
  // The default model does not support it, so it offers to switch instead of doing so.
  expect(store.chat(String(OWNER))).toMatchObject({ fast: false, model: null });
  expect(JSON.stringify(sent.at(-1)!.payload.reply_markup)).toContain("f:=quick");
  await press(OWNER, OWNER, "f:=quick");
  expect(lastText()).toContain("usage credits");
  expect(store.chat(String(OWNER))).toMatchObject({ fast: true, model: "quick" });
  await say(OWNER, OWNER, "hi");
  await say(OWNER, GROUP, "@test_bot hi");
  await say(OWNER, OWNER, "/fast off");
  await say(OWNER, OWNER, "hi");
  expect(turns.map((t) => [t.model, t.fast])).toEqual([["quick", true], [undefined, false], ["quick", false]]);
  await say(OWNER, OWNER, "/fast on");
  expect(store.chat(String(OWNER)).fast).toBe(true);
  await say(OWNER, OWNER, "/model sonnet");
  expect(lastText()).toContain("不支持快速模式");
});

test("only owners can turn on fast mode, even in the private chats of others", async () => {
  config.allowedUsers.push(FRIEND);
  await say(FRIEND, FRIEND, "/model quick");
  await say(FRIEND, FRIEND, "/fast on");
  await press(FRIEND, FRIEND, "f:on");
  await press(FRIEND, FRIEND, "f:=quick");
  await say(FRIEND, GROUP, "/fast on");
  await press(FRIEND, GROUP, "f:=quick");
  config.allowedUsers.pop();
  expect([FRIEND, GROUP].map((id) => store.chat(String(id)).fast)).toEqual([false, false]);
  expect(store.chat(String(FRIEND)).model).toBe("quick");
});

test("only owners see the usage of the account", async () => {
  config.allowedUsers.push(FRIEND);
  await say(FRIEND, FRIEND, "/usage");
  await say(FRIEND, GROUP, "/usage");
  config.allowedUsers.pop();
  expect(sent).toHaveLength(2);
  expect(JSON.stringify(sent)).not.toContain("42");
  await say(OWNER, OWNER, "/usage");
  expect(lastText()).toContain("5 小时：已用 42%");
  expect(turns).toEqual([]);
});

test("says once when fast mode stops having an effect", async () => {
  store.setModels(models);
  store.setFast(String(OWNER), true, "quick");
  let speed: Speed = "limited";
  respond = async (turn) => {
    turn.onSpeed(speed);
    return "answer";
  };
  const texts: string[] = [];
  for (const next of ["limited", "limited", "fast", "no-credits"] as const) {
    speed = next;
    await say(OWNER, OWNER, "hi");
    texts.push(lastText());
  }
  expect(texts.map((text) => text === "answer")).toEqual([false, true, true, false]);
  expect(texts[0]).toContain("限流");
  expect(texts[3]).toContain("credits");
  await say(OWNER, OWNER, "/status");
  expect(lastText()).toContain("快速模式：开（credits 不足");
  // A change during the answer is not overwritten by how that answer went.
  respond = async (turn) => {
    store.setFast(String(OWNER), false);
    turn.onSpeed("limited");
    return "answer";
  };
  await say(OWNER, OWNER, "hi");
  expect(store.chat(String(OWNER))).toMatchObject({ fast: false, speed: null });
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

const photo = (id: string, extra: object = {}) => ({ text: undefined, photo: [{ file_id: "small" }, { file_id: id, file_size: 9 }], ...extra });
const pathsIn = (prompt: string) => [...prompt.matchAll(/^- (\/\S+)/gm)].map((match) => match[1]!);

test("passes a picture or file to Claude as a saved file", async () => {
  await say(OWNER, OWNER, "", photo("large", { caption: "what is this?" }));
  expect(turns[0]!.prompt).toStartWith("what is this?\n\n(Attached files:)");
  const [path] = pathsIn(turns[0]!.prompt);
  expect(readFileSync(path!, "utf8")).toBe("large");
  expect(path).toStartWith(turns[0]!.access.attachments);
  await say(OWNER, OWNER, "", { text: undefined, document: { file_id: "doc", file_name: "../../a b.py" } });
  expect(pathsIn(turns[1]!.prompt)[0]).toMatch(/files\/1\/\d+-1-[^/]*a_b\.py$/);
});

test("handles an album as one message, and a picture that is replied to", async () => {
  await say(FRIEND, GROUP, "", photo("one", { media_group_id: "g", caption: "@test_bot compare" }));
  await say(FRIEND, GROUP, "", photo("two", { media_group_id: "g" }));
  await say(FRIEND, GROUP, "", photo("ignored"));
  await Bun.sleep(900);
  expect(turns).toHaveLength(1);
  expect(pathsIn(turns[0]!.prompt).map((path) => readFileSync(path, "utf8"))).toEqual(["one", "two"]);
  const earlier = { message_id: 1, from: { id: OWNER, first_name: "Olive" }, ...photo("earlier") };
  await say(FRIEND, GROUP, "@test_bot explain", { reply_to_message: earlier });
  expect(pathsIn(turns[1]!.prompt).map((path) => readFileSync(path, "utf8"))).toEqual(["earlier"]);
});

test("says why a file cannot be used", async () => {
  const log = console.error;
  console.error = () => {};
  await say(OWNER, OWNER, "", photo("broken"));
  console.error = log;
  expect(lastText()).toBe("文件没能下载，请重新发送。");
  await say(OWNER, OWNER, "", { text: undefined, document: { file_id: "big", file_size: 21 * 1024 * 1024 } });
  expect(lastText()).toContain("20 MB");
  await say(OWNER, OWNER, "", { text: undefined, voice: { file_id: "v" } });
  expect(lastText()).toContain("还不支持");
  expect(turns).toHaveLength(0);
});

test("files are deleted with their conversation", async () => {
  await say(OWNER, OWNER, "", photo("first"));
  await say(OWNER, OWNER, "/new");
  await say(OWNER, OWNER, "", photo("second"));
  await press(OWNER, OWNER, "d:s1");
  const left = () => readdirSync(files.folder(String(OWNER)));
  expect(left()).toHaveLength(1);
  // Stopped while waiting, so it never became part of a conversation.
  respond = (turn) => new Promise((_, reject) => turn.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  await say(OWNER, OWNER, "long");
  await say(OWNER, OWNER, "", photo("queued"));
  expect(left()).toHaveLength(2);
  await say(OWNER, OWNER, "/stop");
  expect(left()).toHaveLength(1);
  await press(OWNER, OWNER, "d:all");
  expect(existsSync(files.folder(String(OWNER)))).toBe(false);
});

test("folders on the computer are open only to an owner in private", async () => {
  config.readFolders.push("/opened");
  await say(OWNER, OWNER, "hi");
  await say(OWNER, GROUP, "@test_bot hi");
  expect(turns.map((turn) => turn.access.folders)).toEqual([["/opened"], []]);
  config.readFolders.pop();
  expect(turns.map((turn) => turn.access.owner)).toEqual([true, false]);
});

test("each private session of an owner works in its own folder", async () => {
  await say(OWNER, OWNER, "Tax: letter/2026");
  await say(OWNER, OWNER, "go on");
  await say(OWNER, OWNER, "/new");
  await say(OWNER, OWNER, "other");
  await say(OWNER, GROUP, "@test_bot hi");
  const folders = turns.map((turn) => turn.access.work?.folder);
  expect(folders[0]).toMatch(/work\/\d{4}-\d\d-\d\d-Tax-letter-2026-[0-9a-f]{8}$/);
  expect(folders[1]).toBe(folders[0]!);
  expect(folders[2]).not.toBe(folders[0]!);
  expect(folders[3]).toBeUndefined();
  const log = readFileSync(join(folders[0]!, "conversation.md"), "utf8");
  expect(log.match(/^## User/gm)).toHaveLength(2);
  await press(OWNER, OWNER, "d:s1");
  expect(folders.slice(0, 3).map((folder) => existsSync(folder!))).toEqual([false, false, true]);
});

test("keeps the work folder when the transcript is gone", async () => {
  await say(OWNER, OWNER, "one");
  respond = async (turn) => {
    if (turn.sessionId) throw new SessionMissingError("gone");
    return "fresh";
  };
  await say(OWNER, OWNER, "two");
  expect(turns.at(-1)!.access.work!.folder).toBe(turns[0]!.access.work!.folder);
});

test("the conversation file never follows a link out of the work folder", async () => {
  const target = join(root, "target");
  writeFileSync(target, "");
  respond = async (turn) => {
    symlinkSync(target, join(turn.access.work!.folder, "conversation.md"));
    return "ok";
  };
  const log = console.error;
  console.error = () => {};
  await say(OWNER, OWNER, "hi");
  console.error = log;
  expect(lastText()).toBe("ok");
  expect(readFileSync(target, "utf8")).toBe("");
});

test("a group with work enabled opens the work folder to its members, but not other folders", async () => {
  const group = config.groups.get(GROUP)!;
  group.work = true;
  config.readFolders.push("/opened");
  await say(FRIEND, GROUP, "@test_bot build it");
  await say(STRANGER, STRANGER, "hi");
  group.work = false;
  config.readFolders.pop();
  await say(FRIEND, GROUP, "@test_bot again");
  expect(turns.map((turn) => turn.access.work !== null)).toEqual([true, false]);
  expect(turns[0]!.access.folders).toEqual([]);
});

test("deleting a past session leaves the chat's current one and its answer alone", async () => {
  await say(OWNER, OWNER, "old");
  await say(OWNER, OWNER, "/new");
  let finish = (_: string) => {};
  respond = () => new Promise((resolve) => (finish = resolve));
  await say(OWNER, OWNER, "new");
  const [old, current] = turns.map((turn) => turn.access.work!.folder);
  expect(await removeSession(String(OWNER), "s1")).toBe(true);
  expect(await removeSession(String(OWNER), "s1")).toBe(false);
  expect(await removeSession(String(FRIEND), "s2")).toBe(false);
  expect(deleted).toEqual(["s1"]);
  expect([existsSync(old!), existsSync(current!)]).toEqual([false, true]);
  finish("still here");
  await Bun.sleep(5);
  expect(lastText()).toBe("still here");
  expect(store.chat(String(OWNER)).sessionId).toBe("s2");
});

test("sends a file from the work folder to the group and topic that asked", async () => {
  const group = config.groups.get(GROUP)!;
  group.work = true;
  respond = async (turn) => {
    const path = join(turn.access.work!.folder, "报告.pdf");
    writeFileSync(path, "content");
    await turn.sendFile(path);
    await expect(turn.sendFile("/etc/hosts")).rejects.toThrow("Refused");
    return "done";
  };
  await say(FRIEND, GROUP, "@test_bot send it", { is_topic_message: true, message_thread_id: 7 });
  await Bun.sleep(20);
  group.work = false;
  expect(sent.map((s) => s.method)).toEqual(["sendDocument", "sendMessage"]);
  const { payload } = sent[0]!;
  expect(payload).toMatchObject({ chat_id: GROUP, message_thread_id: 7, reply_parameters: { message_id: updateId } });
  expect(payload.document.filename).toBe("报告.pdf");
  expect(lastText()).toBe("done");
});

test("reacts to the message that is being answered, even when others follow", async () => {
  let turn!: TurnRequest;
  let finish = (_: string) => {};
  respond = (started) => {
    turn = started;
    return new Promise((resolve) => (finish = resolve));
  };
  await say(FRIEND, GROUP, "@test_bot well done");
  const asked = updateId;
  await say(FRIEND, GROUP, "just chatting");
  await turn.react("🎉");
  expect(sent).toEqual([
    { method: "setMessageReaction", payload: { chat_id: GROUP, message_id: asked, reaction: [{ type: "emoji", emoji: "🎉" }] } },
  ]);
  finish("thanks");
  await Bun.sleep(5);
  respond = (started) => {
    turn = started;
    return new Promise((_, reject) => started.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  };
  await say(FRIEND, GROUP, "@test_bot again");
  await say(OWNER, GROUP, "/stop");
  await expect(turn.react("👍")).rejects.toThrow("abort");
});

test("accepts only Telegram's reactions, with or without a variation selector", () => {
  expect(REACTIONS.map(toReaction)).toEqual([...REACTIONS]);
  expect(toReaction("\u2764\uFE0F")).toBe("\u2764" as "❤");
  expect(toReaction("🚀")).toBeUndefined();
});

test("a stopped turn sends no more files, and a failure is reported without the token", async () => {
  let turn!: TurnRequest;
  respond = (started) => {
    turn = started;
    return new Promise((_, reject) => started.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  };
  const token = `99:${"a".repeat(35)}`;
  bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "sendDocument") throw new Error(`failed at bot${token}`);
    return prev(method, payload, signal);
  });
  await say(OWNER, OWNER, "hi");
  const path = join(turn.access.work!.folder, "a.txt");
  writeFileSync(path, "x");
  const log = console.error;
  console.error = () => {};
  await expect(turn.sendFile(path)).rejects.toThrow("failed at bot<token>");
  console.error = log;
  await say(OWNER, OWNER, "/stop");
  await expect(turn.sendFile(path)).rejects.toThrow("abort");
});

/** Waits for the bot to have sent this many messages and changes to messages. */
async function upTo(count: number): Promise<void> {
  while (sent.length < count) await Bun.sleep(2);
}

const thought: Step = { kind: "thinking", text: "先想想" };

test("shows in a silent message what Claude is thinking, and answers in another", async () => {
  respond = async (turn) => {
    turn.onSteps([thought], 50);
    await upTo(1);
    return "answer";
  };
  await say(FRIEND, GROUP, "@test_bot hi", { is_topic_message: true, message_thread_id: 7 });
  await settled();
  expect(sent.map((s) => s.method)).toEqual(["sendMessage", "sendMessage", "editMessageText"]);
  const [live, answer, folded] = sent.map((s) => s.payload);
  const place = { chat_id: GROUP, message_thread_id: 7, reply_parameters: { message_id: updateId } };
  expect(live).toMatchObject({ ...place, disable_notification: true, parse_mode: "HTML" });
  expect(live.text).toMatch(/正在思考.*<blockquote>先想想<\/blockquote>/s);
  expect(answer).toMatchObject({ ...place, text: "answer" });
  expect(answer.disable_notification).toBeUndefined();
  expect(folded).toMatchObject({ chat_id: GROUP, message_id: 1001, parse_mode: "HTML" });
  expect(folded.text).toMatch(/思考过程.*<blockquote expandable>先想想<\/blockquote>/s);
});

test("show_thinking = false leaves only the answer", async () => {
  config.showThinking = false;
  respond = async (turn) => {
    turn.onSteps([thought], 50);
    await Bun.sleep(60);
    return "answer";
  };
  await say(OWNER, OWNER, "hi");
  await settled();
  config.showThinking = true;
  expect(sent.map((s) => s.payload.text)).toEqual(["answer"]);
});

test("/stop folds at once what Claude was thinking, and a message still in line leaves no trace", async () => {
  respond = (turn) => {
    turn.onSteps([thought], 50);
    // Claude takes a while to notice, and must not change the message meanwhile.
    turn.signal.addEventListener("abort", () => turn.onSteps([thought, thought], 90));
    return new Promise(() => {});
  };
  await say(OWNER, OWNER, "long");
  await say(OWNER, OWNER, "queued");
  await upTo(1);
  await say(OWNER, OWNER, "/stop");
  await settled();
  await Bun.sleep(40);
  expect(sent.map((s) => s.method).sort()).toEqual(["editMessageText", "sendMessage", "sendMessage"]);
  expect(sent.find((s) => s.method === "editMessageText")!.payload.text).toMatch(/（已中断）.*>先想想</s);
});

test("an answer that could not be sent stays where it was being written", async () => {
  respond = async (turn) => {
    turn.onSteps([thought, { kind: "text", text: "answer" }], 50);
    await upTo(1);
    return "answer";
  };
  bot.api.config.use((prev, method, payload, signal) => {
    if (method === "sendMessage" && sent.length > 0) throw new HttpError("offline", new Error());
    return prev(method, payload, signal);
  });
  await say(OWNER, OWNER, "hi");
  await settled();
  expect(sent.map((s) => s.method)).toEqual(["sendMessage", "editMessageText"]);
  expect(sent[1]!.payload.text).toMatch(/（已中断）.*先想想\nanswer/s);
});

test("an answer waits when Telegram asks for a pause, instead of getting lost", async () => {
  let refused = 0;
  bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "sendMessage" && refused++ === 0) {
      return { ok: false, error_code: 429, description: "Too Many Requests: retry after 0", parameters: { retry_after: 0 } };
    }
    return prev(method, payload, signal);
  });
  await say(OWNER, OWNER, "hi");
  await settled();
  expect(refused).toBe(2);
  expect(sent.map((s) => s.payload.text)).toEqual(["ok"]);
});
