import { expect, test } from "bun:test";
import type { SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import type { BotView, SessionView } from "../cli/bots.ts";
import { Reader } from "../cli/reader.ts";
import { COMPACTED, NO_TRANSCRIPT, readTranscript, turnsOf, type Turn } from "../cli/transcript.ts";
import { serveWeb } from "../cli/web.ts";

const session = (over: Partial<SessionView> = {}): SessionView => ({
  key: "1", chat: "Chat", id: "s1", title: "Title", updatedAt: Date.now(), current: true, answering: false, waiting: 0, usage: null, ...over,
});
const turn = (over: Partial<Turn> = {}): Turn => ({
  prompt: "问", askedAt: "12/25 01:29", steps: [], answer: "答", answeredAt: "12/25 01:30", compacted: false, ...over,
});

const timestamp = "2026-12-24T17:29:00.000Z";
const user = (content: unknown, extra: object = {}) => ({ type: "user", timestamp, message: { role: "user", content }, ...extra }) as SessionStoreEntry;
const claude = (content: object[], extra: object = {}, model = "claude-opus-5-6") =>
  ({ type: "assistant", timestamp, message: { role: "assistant", model, content }, ...extra }) as SessionStoreEntry;
const text = (text: string) => ({ type: "text", text });

test("reads each message with what led to its answer", () => {
  const turns = turnsOf([
    { type: "queue-operation", timestamp } as SessionStoreEntry,
    user([text("天气怎样？")]),
    claude([{ type: "thinking", thinking: "先查一下。" }]),
    claude([text("让我看看。")]),
    claude([{ type: "tool_use", name: "WebSearch", input: { query: "天气" } }]),
    user([{ type: "tool_result", content: "secret page" }]),
    // Without a summary, as in older conversations.
    claude([{ type: "thinking", thinking: "" }]),
    claude([text("晴天。")]),
    claude([text("subagent")], { isSidechain: true }),
    user([text("停")]),
    claude([text("No response requested.")], {}, "<synthetic>"),
    user([text("再来")]),
    claude([text("API Error: 529")], { isApiErrorMessage: true }, "<synthetic>"),
  ]);
  expect(turns).toMatchObject([
    {
      prompt: "天气怎样？",
      steps: [{ kind: "thinking", text: "先查一下。" }, { kind: "text", text: "让我看看。" }, { kind: "tool", text: "🔍 搜索网页：天气" }],
      answer: "晴天。",
      compacted: false,
    },
    { prompt: "停", steps: [], answer: "", answeredAt: "" },
    { prompt: "再来", answer: "API Error: 529" },
  ]);
  expect(turns[0]!.askedAt).toMatch(/^12\/2\d \d\d:\d\d$/);
});

test("shows messages from before a compaction, but not what Claude Code notes for itself", () => {
  const turns = turnsOf([
    user([text("旧")]),
    claude([text("旧的回答")]),
    { type: "system", subtype: "compact_boundary", timestamp } as SessionStoreEntry,
    user("This session is being continued", { isCompactSummary: true }),
    user("caveat", { isMeta: true }),
    user("<command-name>/compact</command-name>"),
    user("<local-command-stdout>Compacted</local-command-stdout>"),
    user([text("[Request interrupted by user]")]),
    user([text("新")]),
    claude([text("新的回答")]),
  ]);
  expect(turns.map(({ prompt, answer, compacted }) => [prompt, answer, compacted])).toEqual([
    ["旧", "旧的回答", true],
    ["新", "新的回答", false],
  ]);
});

test("a conversation without a transcript is not an error", async () => {
  expect(await readTranscript("00000000-0000-4000-8000-000000000000")).toBeNull();
});

const plain = (lines: string[]) => lines.map((line) => Bun.stripANSI(line));

test("the reader fits any window and loses nothing", () => {
  const long = Array.from({ length: 30 }, (_, i) => `第 ${i} 行 word${i} 中文字很多很多😀`).join("\n");
  const turns = [turn({ prompt: long, steps: [{ kind: "thinking", text: long }] }), turn({ answer: `${long}\n\n\tend`, compacted: true })];
  for (const [width, height] of [[24, 6], [60, 12], [80, 24], [200, 50]] as const) {
    const reader = new Reader(session({ title: "标题".repeat(60), chat: "群".repeat(60) }), turns);
    reader.press("t");
    reader.draw(width, height);
    reader.press("g");
    let seen = "";
    let last = "";
    while (true) {
      const lines = reader.draw(width, height);
      expect(lines).toHaveLength(height);
      for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
      const page = plain(lines).join("\n");
      if (page === last) break;
      last = page;
      seen += plain(lines).slice(3, -2).join("");
      reader.press("j");
    }
    expect(last).toContain("已到最后");
    const squeezed = seen.replace(/\s/g, "");
    for (const i of [0, 15, 29]) expect(squeezed).toContain(`第${i}行`);
    expect(squeezed).toContain("end");
  }
});

test("the reader follows new messages at the end, and stays put further up", () => {
  const turns = Array.from({ length: 20 }, (_, i) => turn({ prompt: `问 ${i}`, answer: `答 ${i}` }));
  const reader = new Reader(session(), turns.slice(0, 19));
  const screen = () => plain(reader.draw(60, 20)).join("\n");
  expect(screen()).toContain("答 18");
  reader.update(session(), turns);
  expect(screen()).toContain("答 19");
  reader.press("\x1b[5~");
  const before = screen();
  expect(before).not.toContain("答 19");
  reader.update(session(), [...turns, turn({ answer: "新的" })]);
  expect(screen().split("\n").slice(0, -1)).toEqual(before.split("\n").slice(0, -1));
  reader.press("G");
  expect(screen()).toContain("新的");
  reader.press("g");
  expect(screen()).toContain("问 0");
  // With nothing to scroll, it goes on following.
  const short = new Reader(session(), [turn()]);
  short.draw(60, 20);
  short.press("k");
  short.draw(60, 20);
  short.update(session(), turns);
  expect(plain(short.draw(60, 20)).join("\n")).toContain("答 19");
});

test("the reader stays with the same turn when something else in it changes its length", () => {
  const steps = Array.from({ length: 9 }, (_, i) => ({ kind: "thinking", text: `想法 ${i} ${"字".repeat(50)}` }) as const);
  const turns = Array.from({ length: 20 }, (_, i) => turn({ prompt: `问 ${i}`, steps, answer: `答 ${i}` }));
  const reader = new Reader(session(), turns);
  const top = (width = 80) => plain(reader.draw(width, 20))[4]!.trim();
  top();
  while (top() !== "问 9") reader.press("k");
  reader.press("t");
  expect(top()).toBe("问 9");
  expect(top(40)).toBe("问 9");
  reader.press("t");
  expect(top()).toBe("问 9");
  reader.update(session(), null);
  expect(plain(reader.draw(80, 20))[3]).toContain(NO_TRANSCRIPT.slice(0, 12));
});

test("the reader folds the thinking, except of an answer that is under way", () => {
  const steps = [{ kind: "thinking", text: "想一想" }, { kind: "tool", text: "🔍 搜索网页：天气" }] as const;
  const reader = new Reader(session(), [turn({ steps: [...steps] })]);
  const screen = () => plain(reader.draw(80, 24)).join("\n");
  expect(screen()).toContain("思考和工具（2 步");
  expect(screen()).not.toContain("想一想");
  reader.press("t");
  expect(screen()).toContain("想一想");
  reader.press("t");
  reader.update(session({ answering: true }), [turn({ steps: [...steps], answer: "", answeredAt: "" })]);
  expect(screen()).toMatch(/想一想[\s\S]*天气[\s\S]*正在回答…/);
  reader.update(session(), [turn({ answer: "", compacted: true })]);
  expect(screen()).toMatch(/没有回答[\s\S]*压缩成摘要/);
  reader.update(session(), null);
  expect(screen()).toContain(NO_TRANSCRIPT.slice(0, 12));
});

test("messages cannot control the terminal", () => {
  const evil = "a\x1b[2J\x1b]0;title\x07b\r\u202ec";
  const lines = new Reader(session({ title: evil }), [turn({ prompt: evil, answer: evil })]).draw(60, 20);
  const own = /\x1b\[\d+m/g;
  expect(lines.join("\n").replace(own, "")).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f\u202e]/);
});

test("the web console shows the messages of listed conversations only, and only with its secret", async () => {
  const read: string[] = [];
  const view = { name: "default", username: "@b", state: "running", startedAt: 0, problem: null, usage: null, chats: new Map(), models: [] };
  const sessions = [session({ answering: true }), session({ id: "gone", current: false }), session({ key: "2", id: null })];
  const web = serveWeb(async () => [{ ...view, sessions } as BotView], undefined, async (id) => {
    read.push(id);
    return id === "gone" ? null : [turn({ compacted: true }), turn({ answer: "", answeredAt: "" })];
  });
  const { origin, hash } = new URL(web.url);
  const get = async (row: string, secret = hash.slice(1)) => {
    const response = await fetch(`${origin}/api/messages?row=${encodeURIComponent(row)}`, { headers: { "x-secret": secret } });
    return { status: response.status, body: (await response.json()) as any };
  };
  expect((await get("default/1/s1", "")).status).toBe(401);
  for (const row of ["default", "default/1/other", "default/2/new", "other/1/s1", ""]) expect((await get(row)).status).toBe(404);
  expect(read).toEqual([]);

  const { status, body } = await get("default/1/s1");
  expect(status).toBe(200);
  expect(body).toMatchObject({ title: "Title", problem: "", turns: [{ answer: "答", missing: "", note: COMPACTED }, { answer: "", running: true, note: "" }] });
  expect(body.turns[1].missing).toContain("正在回答");
  expect((await get("default/1/gone")).body).toMatchObject({ problem: NO_TRANSCRIPT, turns: [] });
  expect(read).toEqual(["s1", "gone"]);

  const list = (await (await fetch(`${origin}/api/bots`, { headers: { "x-secret": hash.slice(1) } })).json()) as any;
  web.stop();
  expect(list.bots[0].chats.map((chat: any) => chat.current.readable)).toEqual([true, false]);
});
