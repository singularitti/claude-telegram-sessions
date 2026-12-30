import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { plist, systemdRun } from "../cli/background.ts";
import type { BotView, SessionView } from "../cli/bots.ts";
import { actionsFor } from "../cli/actions.ts";
import { fit, rowId, rowsOf, wrap } from "../cli/rows.ts";
import { draw } from "../cli/screen.ts";
import { serveWeb } from "../cli/web.ts";
import { endSession, getStatus, removeSession, requestShutdown, resumeSession, serveControl, setFast, stopAnswer } from "../src/control.ts";
import { Store } from "../src/store.ts";

const session = (over: Partial<SessionView> = {}): SessionView => ({
  key: "1", chat: "Chat", id: "s1", title: "Title", updatedAt: Date.now(), current: true, answering: false, waiting: 0, usage: null, ...over,
});
const bot = (over: Partial<BotView> = {}): BotView => ({
  name: "default", username: "@b", state: "running", startedAt: Date.now(), problem: null, usage: null, sessions: [], chats: new Map(), models: [], ...over,
});

const ids = (b: BotView, id: string | null = null) => {
  const row = rowsOf([b]).find((row) => (row.session?.id ?? null) === id && (id !== null || !row.session));
  return actionsFor(row!).map((action) => action.id);
};

test("offers only what fits the state of a bot or conversation", () => {
  const past = session({ id: "old", current: false });
  expect(ids(bot())).toEqual(["stop-bot"]);
  expect(ids(bot({ state: "starting" }))).toEqual(["stop-bot"]);
  expect(ids(bot({ state: "stopped" }))).toEqual(["start"]);
  expect(ids(bot({ sessions: [session()] }), "s1")).toEqual(["end", "delete"]);
  expect(ids(bot({ sessions: [session({ answering: true })] }), "s1")).toEqual(["stop-answer", "delete"]);
  expect(ids(bot({ sessions: [past] }), "old")).toEqual(["resume", "delete"]);
  expect(ids(bot({ state: "stopped", sessions: [past] }), "old")).toEqual(["resume", "delete"]);
  expect(ids(bot({ state: "stopped", sessions: [session()] }), "s1")).toEqual(["delete"]);
  // It may not answer yet.
  expect(ids(bot({ state: "starting", sessions: [session()] }), "s1")).toEqual([]);
  // Claude has not opened it yet, so there is nothing to delete.
  const fresh = bot({ sessions: [session({ id: null, waiting: 1 })] });
  expect(actionsFor(rowsOf([fresh])[1]!).map((action) => action.id)).toEqual(["stop-answer"]);
});

test("asks before anything is interrupted or lost", () => {
  const past = session({ id: "old", current: false });
  const confirm = (id: string, ...others: SessionView[]) =>
    actionsFor(rowsOf([bot({ sessions: [...others, past] })]).find((row) => row.session?.id === "old")!).find((a) => a.id === id)!.confirm;
  expect(confirm("delete")).not.toBeNull();
  expect(confirm("resume", session())).toBeNull();
  expect(confirm("resume", session({ answering: true }))).not.toBeNull();
  expect(confirm("resume", session({ id: null, waiting: 1 }))).not.toBeNull();
  expect(confirm("resume", session({ key: "2", answering: true }))).toBeNull();
});

const models = [
  { value: "default", resolvedModel: "claude-opus-5-6", displayName: "Default" },
  { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6" },
  { value: "claude-opus-5-5", displayName: "Opus 5.5", supportsFastMode: true },
];

test("offers fast mode with its model and cost, once per chat", async () => {
  const sessions = [session({ key: "-1", chat: "群".repeat(40) }), session({ key: "-1", id: "old", current: false })];
  const view = (model: string | null, fast = false, speed: "limited" | null = null) =>
    bot({ sessions, models, chats: new Map([["-1", { model, fast, speed }]]) });
  const fast = (b: BotView) => actionsFor(rowsOf([b])[1]!).find((action) => action.key === "f")!;

  expect(ids(view(null), "s1")).toEqual(["end", "fast-on", "delete"]);
  expect(fast(view(null)).confirm!.detail).toMatch(/Opus 5\.6 不支持，模型会换成 Opus 5\.5。.*\$8.*群里所有人/);
  expect(fast(view("claude-opus-5-5")).confirm!.detail).not.toContain("换成");
  expect(fast(view(null, true))).toMatchObject({ id: "fast-off", confirm: null });
  // Before the bot has listed the models there is no telling what it would cost.
  expect(fast({ ...view(null), models: [] })).toBeUndefined();

  const lines = (b: BotView, confirm = null as ReturnType<typeof fast>["confirm"], width = 60) =>
    draw({ bots: [b], plan: null, selected: 1, message: "", confirm }, width, 24).map((line) => Bun.stripANSI(line));
  expect(lines(view("claude-opus-5-5")).find((line) => line.includes("聊天："))).toEndWith("… · Opus 5.5");
  expect(lines(view("claude-opus-5-5", true)).find((line) => line.includes("聊天："))).toEndWith("… · Opus 5.5 · ↯ 快速");
  expect(lines(view("claude-opus-5-5", true, "limited")).join()).toContain("限流");
  expect(lines(view(null, true), null, 80).join()).toContain("当前模型不支持");
  // What it costs is shown in full, however narrow the window.
  const { confirm } = fast(view(null));
  const squeeze = (text: string) => text.replace(/\s/g, "");
  for (const width of [40, 60, 200]) {
    const shown = lines(view(null), confirm, width);
    expect(squeeze(shown.join(""))).toContain(squeeze(confirm!.detail));
    for (const line of shown) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
  }

  const web = serveWeb(async () => [view("claude-opus-5-5", true)]);
  const { origin, hash } = new URL(web.url);
  const list = (await (await fetch(`${origin}/api/bots`, { headers: { "x-secret": hash.slice(1) } })).json()) as any;
  web.stop();
  const [chat] = list.bots[0].chats;
  expect(chat).toMatchObject({ row: "default/-1/s1", model: "Opus 5.5", fast: { text: "↯ 快速", works: true }, actions: [{ id: "fast-off" }] });
  expect([chat.current, ...chat.past].flatMap((one) => one.actions.map((action: { id: string }) => action.id))).toEqual(["end", "delete", "resume", "delete"]);
});

test("wraps at words, and in the middle of what is too long", () => {
  expect(wrap("ab中文c", 3)).toEqual(["ab", "中", "文c"]);
  expect(wrap("请使用telegram", 10)).toEqual(["请使用", "telegram"]);
  expect(wrap("see the abcdefghi end\n\n\tx\x1b", 7)).toEqual(["see the", "abcdefg", "hi end", "", "    x"]);
});

test("groups conversations by chat, the latest chat first", () => {
  const sessions = [
    session({ id: "a", key: "1", updatedAt: 1 }),
    session({ id: "b", key: "2", updatedAt: 5, current: false }),
    session({ id: "c", key: "1", updatedAt: 2, current: false }),
    session({ id: "d", key: "1", updatedAt: 3, current: false }),
  ];
  expect(rowsOf([bot({ sessions })]).map((row) => row.session?.id)).toEqual([undefined, "b", "a", "d", "c"]);
  // Every row that can be selected is on the screen, in the same order.
  rowsOf([bot({ sessions })]).forEach((row, selected) => {
    const line = draw({ bots: [bot({ sessions })], plan: null, selected, message: "", confirm: null }, 80, 40).find((text) => text.includes("▸"))!;
    expect(line).toContain(row.session ? (row.session.current ? "当前" : "以前") : "Bot");
  });
});

test("says how to see the messages of a conversation, if it has any yet", () => {
  const sessions = [session(), session({ id: "old", current: false }), session({ key: "2", id: null, waiting: 1 })];
  const shown = (selected: number) => draw({ bots: [bot({ sessions })], plan: null, selected, message: "", confirm: null }, 80, 24).map((line) => Bun.stripANSI(line));
  expect([0, 1, 2, 3].map((row) => shown(row).some((line) => /Enter +查看消息/.test(line)))).toEqual([false, true, true, false]);
  // The list must not jump while someone moves through it.
  expect(new Set([0, 1, 2, 3].map((row) => shown(row).length)).size).toBe(1);
});

test("fits any size of terminal and keeps the selected row in view", () => {
  const sessions = Array.from({ length: 60 }, (_, i) => session({ id: `s${i}`, current: i === 0, title: `标题很长的对话😀 ${i}`.repeat(4), chat: "群".repeat(30) }));
  const bots = [bot({ problem: "x".repeat(300), sessions })];
  const confirm = actionsFor(rowsOf(bots)[1]!).at(-1)!.confirm;
  const meter = { name: "每周 Fable", used: "95%", percent: 95, note: "快用完了 · 5 天 16 小时后重置", level: "critical" as const };
  const plan = { title: "Claude 账号用量", note: "", meters: [meter, meter, meter] };
  for (const [width, height] of [[60, 10], [80, 24], [200, 50]] as const) {
    for (const selected of [0, 30, 60]) {
      for (const question of [null, confirm]) {
        const lines = draw({ bots, plan, selected, message: "", confirm: question }, width, height);
        expect(lines.length).toBeLessThanOrEqual(height);
        for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
        expect(lines.filter((line) => line.includes("▸"))).toHaveLength(1);
        // What will be lost must never be cut off.
        if (question) expect(lines.join("\n")).toContain(question.detail);
      }
    }
  }
});

test("titles from chats cannot control the terminal", () => {
  expect(fit("a\x1b[2Jb\x07\nc\u202e", 20)).toBe("a[2Jb c");
});

test("rows of different bots and chats stay apart", () => {
  const bots = [bot({ sessions: [session(), session({ key: "2" })] }), bot({ name: "work", sessions: [session()] })];
  expect(new Set(rowsOf(bots).map(rowId)).size).toBe(5);
});

test("the web console needs its secret, and does only what the page showed", async () => {
  const sessions = [session({ answering: true }), session({ id: "old", current: false })];
  const done: string[] = [];
  let bots = [bot({ sessions: [session(), sessions[1]!] })];
  const web = serveWeb(
    async () => bots,
    (row) => actionsFor(row).map((action) => ({
      ...action,
      run: async () => {
        done.push(`${action.id} ${rowId(row)}`);
        if (action.id === "delete") throw new Error("no");
        return "ok";
      },
    })),
  );
  const { origin, hash, hostname } = new URL(web.url);
  expect(hostname).toBe("127.0.0.1");
  const headers = { "x-secret": hash.slice(1) };
  const act = async (body: object, given: Record<string, string> = headers) => {
    const response = await fetch(`${origin}/api/act`, { method: "POST", headers: given, body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as { message?: string; confirm?: { question: string } } };
  };

  const page = await fetch(origin);
  expect(await page.text()).not.toContain(hash.slice(1));
  expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
  expect((await fetch(`${origin}/api/bots`)).status).toBe(401);
  const resume = { row: "default/1/old", action: "resume", confirm: null };
  expect((await act(resume, {})).status).toBe(401);
  expect((await act(resume, { "x-secret": "x".repeat(43) })).status).toBe(401);
  expect((await fetch(`${origin}/..%2fbots.ts`)).status).toBe(404);
  expect(done).toEqual([]);

  const list = (await (await fetch(`${origin}/api/bots`, { headers })).json()) as { bots: { chats: { current: object; past: object[] }[] }[] };
  expect(list.bots[0]!.chats[0]).toMatchObject({ current: { row: "default/1/s1" }, past: [{ row: "default/1/old" }] });
  expect(await act(resume)).toEqual({ status: 200, body: { message: "ok" } });

  // An answer has begun since the page was drawn, so it has to ask first.
  bots = [bot({ sessions })];
  const asked = await act(resume);
  expect(asked.status).toBe(409);
  expect(done).toHaveLength(1);
  expect((await act({ ...resume, confirm: asked.body.confirm })).status).toBe(200);
  expect((await act({ ...resume, action: "delete" })).status).toBe(409);
  expect((await act({ ...resume, action: "end" })).status).toBe(409);
  expect((await act({ ...resume, row: "default/1/gone" })).status).toBe(409);
  expect(done).toEqual(["resume default/1/old", "resume default/1/old"]);
  const { confirm } = (await act({ ...resume, action: "delete" })).body;
  expect(await act({ ...resume, action: "delete", confirm })).toEqual({ status: 500, body: { message: "no" } });
  web.stop();
});

test("the control socket is private and carries each request", async () => {
  const folder = mkdtempSync(join(tmpdir(), "ctl-"));
  const socket = join(folder, "bot.sock");
  expect(await getStatus(socket)).toBeNull();
  // As left behind by a crash.
  writeFileSync(socket, "");
  const calls: unknown[] = [];
  const server = serveControl(socket, {
    status: () => ({ online: true, pid: 7, startedAt: 5, model: null, activity: [] }),
    stop: (key) => calls.push(["stop", key]),
    end: (key, id) => calls.push(["end", key, id]),
    resume: (key, id) => {
      calls.push(["resume", key, id]);
      return id === "s1";
    },
    fast: (key, on, model) => calls.push(["fast", key, on, model]),
    remove: async (key, id) => {
      calls.push(["remove", key, id]);
      if (id === "broken") throw new Error("no");
      return id === "s1";
    },
    shutdown: () => calls.push(["shutdown"]),
  });
  expect(statSync(socket).mode & 0o077).toBe(0);
  expect(await getStatus(socket)).toEqual({ online: true, pid: 7, startedAt: 5, model: null, activity: [] });
  await stopAnswer(socket, "-1:2");
  await endSession(socket, "1", "s1");
  expect(await resumeSession(socket, "1", "s1")).toBe(true);
  expect(await resumeSession(socket, "1", "other")).toBe(false);
  const error = console.error;
  console.error = () => {};
  expect(await removeSession(socket, "1", "s1")).toBe(true);
  expect(await removeSession(socket, "1", "other")).toBe(false);
  expect(await removeSession(socket, "1", "broken")).toBe(false);
  console.error = error;
  calls.length = 3;
  await setFast(socket, "1", true, "quick");
  await setFast(socket, "1", false);
  await requestShutdown(socket);
  await Bun.sleep(80);
  expect(calls).toEqual([["stop", "-1:2"], ["end", "1", "s1"], ["resume", "1", "s1"], ["fast", "1", true, "quick"], ["fast", "1", false, undefined], ["shutdown"]]);
  server.stop();
  expect(await getStatus(socket)).toBeNull();
  rmSync(folder, { recursive: true });
});

test("lists every session and marks the current one of each chat", () => {
  const store = new Store(":memory:");
  store.recordSession("1", "a", "A", true, 1);
  store.recordSession("1", "b", "B", true, 2);
  store.recordSession("2", "c", "C", true, 3);
  store.clearSession("2");
  expect(store.allSessions().map((s) => [s.id, s.key, s.current])).toEqual([["c", "2", false], ["b", "1", true], ["a", "1", false]]);
  store.close();
});

test.if(process.platform === "darwin")("writes a valid property list, even for unusual paths", () => {
  const text = plist("work", "/l & g", "/a & b/<c>", "/bin/bun", { CLAUDE_CONFIG_DIR: "/x & y", SECRET: "no" });
  const check = Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", "-"], { stdin: Buffer.from(text) });
  expect(JSON.parse(check.stdout.toString())).toMatchObject({
    Label: "claude-telegram-sessions.work",
    ProgramArguments: ["/bin/bun", "/a & b/<c>/src/index.ts", "work"],
    EnvironmentVariables: { CLAUDE_CONFIG_DIR: "/x & y" },
    StandardOutPath: "/l & g",
  });
  expect(text).not.toContain("SECRET");
});

test("runs as a systemd unit that restarts after a crash, without showing values from the environment", () => {
  const command = systemdRun("work", "/l/bot.log", "/a", "/bin/bun", { PATH: "/p", HTTPS_PROXY: "http://user:pass@x", OTHER: "no" });
  expect(command).toContain("--unit=claude-telegram-sessions.work");
  expect(command).toContain("--property=Restart=always");
  expect(command).toContain("--property=StandardOutput=append:/l/bot.log");
  expect(command.filter((part) => part.startsWith("--setenv"))).toEqual(["--setenv=PATH", "--setenv=HTTPS_PROXY"]);
  expect(command.slice(-3)).toEqual(["/bin/bun", "/a/src/index.ts", "work"]);
});
