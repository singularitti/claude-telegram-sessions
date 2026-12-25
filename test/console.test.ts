import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { plist, type BotView, type SessionView } from "../cli/bots.ts";
import { canDelete, draw, fit, rowId, rowsOf, stopAction } from "../cli/screen.ts";
import { endSession, getStatus, removeSession, requestShutdown, serveControl, stopAnswer } from "../src/control.ts";
import { Store } from "../src/store.ts";

const session = (over: Partial<SessionView> = {}): SessionView => ({
  key: "1", chat: "Chat", id: "s1", title: "Title", updatedAt: Date.now(), current: true, answering: false, waiting: 0, ...over,
});
const bot = (over: Partial<BotView> = {}): BotView => ({
  name: "default", username: "@b", state: "running", startedAt: Date.now(), problem: null, sessions: [], ...over,
});

test("the stop key never does more than the row shows", () => {
  const action = (b: BotView) => stopAction(rowsOf([b]).at(-1));
  expect(action(bot())).toBe("stop-bot");
  expect(action(bot({ state: "starting" }))).toBe("stop-bot");
  expect(action(bot({ state: "stopped" }))).toBeNull();
  expect(action(bot({ sessions: [session({ answering: true })] }))).toBe("stop-answer");
  expect(action(bot({ sessions: [session({ id: null, waiting: 1 })] }))).toBe("stop-answer");
  expect(action(bot({ sessions: [session()] }))).toBe("end-session");
  expect(action(bot({ sessions: [session({ current: false })] }))).toBeNull();
  expect(action(bot({ state: "stopped", sessions: [session()] }))).toBeNull();
});

test("past sessions can be deleted, but not what has no ID or while the bot connects", () => {
  const can = (b: BotView) => canDelete(rowsOf([b]).at(-1));
  expect(can(bot({ sessions: [session({ current: false })] }))).toBe(true);
  expect(can(bot({ sessions: [session({ answering: true })] }))).toBe(true);
  expect(can(bot({ state: "stopped", sessions: [session()] }))).toBe(true);
  expect(can(bot({ state: "starting", sessions: [session()] }))).toBe(false);
  expect(can(bot({ sessions: [session({ id: null, answering: true })] }))).toBe(false);
  expect(can(bot())).toBe(false);
});

test("fits any size of terminal and keeps the selected row in view", () => {
  const sessions = Array.from({ length: 60 }, (_, i) => session({ id: `s${i}`, title: `标题很长的对话😀 ${i}`.repeat(4), chat: "群".repeat(30) }));
  const bots = [bot({ problem: "x".repeat(300), sessions })];
  for (const [width, height] of [[60, 10], [80, 24], [200, 50]] as const) {
    for (const selected of [0, 30, 60]) {
      const lines = draw({ bots, selected, message: "", confirm: null }, width, height);
      expect(lines.length).toBeLessThanOrEqual(height);
      for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
      expect(lines.filter((line) => line.includes("▸"))).toHaveLength(1);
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

test("the control socket is private and carries each request", async () => {
  const folder = mkdtempSync(join(tmpdir(), "ctl-"));
  const socket = join(folder, "bot.sock");
  expect(await getStatus(socket)).toBeNull();
  // As left behind by a crash.
  writeFileSync(socket, "");
  const calls: unknown[] = [];
  const server = serveControl(socket, {
    status: () => ({ online: true, startedAt: 5, activity: [] }),
    stop: (key) => calls.push(["stop", key]),
    end: (key, id) => calls.push(["end", key, id]),
    remove: async (key, id) => {
      calls.push(["remove", key, id]);
      if (id === "broken") throw new Error("no");
      return id === "s1";
    },
    shutdown: () => calls.push(["shutdown"]),
  });
  expect(statSync(socket).mode & 0o077).toBe(0);
  expect(await getStatus(socket)).toEqual({ online: true, startedAt: 5, activity: [] });
  await stopAnswer(socket, "-1:2");
  await endSession(socket, "1", "s1");
  const error = console.error;
  console.error = () => {};
  expect(await removeSession(socket, "1", "s1")).toBe(true);
  expect(await removeSession(socket, "1", "other")).toBe(false);
  expect(await removeSession(socket, "1", "broken")).toBe(false);
  console.error = error;
  calls.length = 2;
  await requestShutdown(socket);
  await Bun.sleep(80);
  expect(calls).toEqual([["stop", "-1:2"], ["end", "1", "s1"], ["shutdown"]]);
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

test("writes a valid property list, even for unusual paths", () => {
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
