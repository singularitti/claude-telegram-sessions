import { homedir } from "node:os";
import { expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { GrammyError, HttpError } from "grammy";
import { redact } from "../src/claude.ts";
import { patiently, Progress, type Gate } from "../src/progress.ts";
import { splitAnswer, StepCollector, stepsOf, type Step } from "../src/steps.ts";

const event = (event: object) => ({ type: "stream_event", event }) as SDKMessage;
const start = (type: string) => event({ type: "content_block_start", index: 0, content_block: { type } });
const grow = (type: "thinking" | "text", text: string) =>
  event({ type: "content_block_delta", index: 0, delta: { type: `${type}_delta`, [type]: text } });
const whole = (...content: object[]) => ({ type: "assistant", message: { content } }) as SDKMessage;
const estimate = (tokens: number) => ({ type: "system", subtype: "thinking_tokens", estimated_tokens_delta: tokens }) as SDKMessage;

const think = (text: string): Step => ({ kind: "thinking", text });
const say = (text: string): Step => ({ kind: "text", text });
const search: Step = { kind: "tool", text: "🔍 搜索网页：天气" };

test("follows thoughts, tools and the answer while they are being written", () => {
  const steps = new StepCollector((text) => text);
  expect(steps.add(start("thinking"))).toEqual([think("")]);
  // Some models only count until the thought is complete.
  expect(steps.add(estimate(50))).toEqual([think("")]);
  steps.add(estimate(100));
  expect(steps.tokens).toBe(150);
  expect(steps.add(grow("thinking", "先查"))).toEqual([think("先查")]);
  expect(steps.add(grow("thinking", "天气。"))).toEqual([think("先查天气。")]);
  expect(steps.add(whole({ type: "thinking", thinking: "先查天气。\n" }))).toEqual([think("先查天气。")]);
  expect(steps.add(event({ type: "content_block_stop", index: 0 }))).toBeNull();
  expect(steps.add(whole({ type: "tool_use", name: "WebSearch", input: { query: "天气" } }))).toEqual([think("先查天气。"), search]);
  steps.add(start("text"));
  expect(steps.add(grow("text", "晴天"))).toEqual([think("先查天气。"), search, say("晴天")]);
});

test("an attempt that failed leaves nothing behind", () => {
  const steps = new StepCollector((text) => text);
  steps.add(start("text"));
  steps.add(grow("text", "一半"));
  steps.add(event({ type: "message_start" }));
  expect(steps.add({ ...whole({ type: "text", text: "API Error: 529" }), error: "overloaded" } as SDKMessage)).toBeNull();
  expect(steps.add(whole({ type: "text", text: "完整" }))).toEqual([say("完整")]);
});

test("never shows part of a private address or path, even for a moment", () => {
  const steps = new StepCollector((text) => redact(text, "some.one@example.com"));
  steps.add(start("thinking"));
  let last = "";
  for (const letter of `看看${homedir()}/a.txt，再写信给some.one@example.com。`) {
    last = steps.add(grow("thinking", letter))!.at(-1)!.text;
    expect(last).not.toMatch(/some|\/U|\/h/);
  }
  expect(last).toBe("看看~/a.txt，再写信给[已隐藏]。");
  // A long command is cut, but not in the middle of an address.
  const run = whole({ type: "tool_use", name: "Bash", input: { command: `${"x".repeat(186)} some.one@example.com` } });
  expect(steps.add(run)!.at(-1)!.text).toEndWith("x [已隐藏]");
});

test("describes tools in one line, without folders", () => {
  const use = (name: string, input: object) => stepsOf([{ type: "tool_use", name, input }])[0]!.text;
  expect(use("Read", { file_path: "/Users/someone/work/a.pdf" })).toBe("📄 读取 a.pdf");
  expect(use("Bash", { command: "ls\n  -l" })).toBe("💻 运行命令：ls -l");
  expect(use("Bash", { command: "ls", description: "List files" })).toBe("💻 运行命令：List files");
  expect(use("mcp__telegram__react", { emoji: "👍" })).toBe("");
  expect(use("Other", {})).toBe("🔧 使用工具 Other");
  expect(use("WebSearch", { query: "😀".repeat(300) }).isWellFormed()).toBe(true);
});

test("the answer is what follows the last thought or tool", () => {
  expect(splitAnswer([say("让我查一下。"), search, say("晴天"), say("带伞")])).toEqual({ before: [say("让我查一下。"), search], answer: "晴天\n\n带伞" });
  expect(splitAnswer([think("嗯")])).toEqual({ before: [think("嗯")], answer: "" });
});

type Call = [method: "send" | "edit" | "remove", html?: string];

function progress(fail: (call: number) => unknown = () => undefined, gate: Gate = { opensAt: 0 }, idle = 10_000) {
  const calls: Call[] = [];
  const did = async (...[method, html]: Call) => {
    // How long it took depends on the computer.
    calls.push(html === undefined ? [method] : [method, html.replace(/\d+ 秒/, "N 秒")]);
    const error = fail(calls.length);
    if (error) throw error;
    return 7;
  };
  const board = {
    send: (html: string) => did("send", html),
    edit: (_id: number, html: string) => did("edit", html),
    remove: () => did("remove"),
  };
  const upTo = async (count: number) => {
    while (calls.length < count) await Bun.sleep(2);
  };
  return { calls, upTo, progress: new Progress(board, { first: 20, silent: 80, every: 10, idle }, gate) };
}

const offline = new HttpError("offline", new Error());
const tooMany = (seconds: number) =>
  new GrammyError("x", { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: seconds } }, "editMessageText", {});

test("shows each thought at once, and folds them all when the answer is there", async () => {
  const { calls, upTo, progress: board } = progress();
  board.update([], 0);
  board.update([think("")], 120);
  await upTo(1);
  board.update([think("a < b\n\n所以")], 200);
  await upTo(2);
  board.update([think("a < b\n\n所以"), search], 200);
  await upTo(3);
  board.update([think("a < b\n\n所以"), search, say("晴天")], 200);
  await upTo(4);
  // Nothing has changed since, so there is nothing to send.
  await Bun.sleep(40);
  await board.stop();
  await board.fold(true);
  expect(calls).toEqual([
    ["send", "<b>💭 正在思考 · N 秒 · 约 120 token</b>"],
    ["edit", "<b>💭 正在思考 · N 秒 · 约 200 token</b>\n<blockquote>a &lt; b\n所以</blockquote>"],
    ["edit", "<b>🛠 正在使用工具 · N 秒</b>\n<blockquote>a &lt; b\n所以\n🔍 搜索网页：天气</blockquote>"],
    ["edit", "<b>✍️ 正在回答 · N 秒</b>\n<blockquote>a &lt; b\n所以\n🔍 搜索网页：天气\n晴天</blockquote>"],
    ["edit", "<b>💭 思考过程 · N 秒</b>\n<blockquote expandable>a &lt; b\n所以\n🔍 搜索网页：天气</blockquote>"],
  ]);
});

test("an answer that is there soon, or needs no thought, leaves no such message", async () => {
  const quick = progress();
  quick.progress.update([think("嗯")], 10);
  await quick.progress.stop();
  await quick.progress.fold(true);
  await Bun.sleep(40);
  expect(quick.calls).toEqual([]);

  const { calls, upTo, progress: long } = progress();
  const began = Date.now();
  long.update([{ kind: "tool", text: "" }, say("很久")], 0);
  await upTo(1);
  expect(Date.now() - began).toBeGreaterThanOrEqual(80);
  await long.stop();
  await long.fold(true);
  expect(calls).toEqual([["send", "<b>✍️ 正在回答 · N 秒</b>\n<blockquote>很久</blockquote>"], ["remove"]]);
});

test("what was written of an answer stays when it was interrupted", async () => {
  const { calls, upTo, progress: board } = progress();
  board.update([think("嗯"), say("一半")], 0);
  await upTo(1);
  await board.stop();
  await board.fold(false);
  expect(calls.at(-1)).toEqual(["edit", "<b>💭 思考过程（已中断） · N 秒</b>\n<blockquote expandable>嗯\n一半</blockquote>"]);
});

test("keeps the latest lines of a long thought, within Telegram's limit", async () => {
  const { calls, upTo, progress: board } = progress();
  board.update([think(`开头${"😀<&".repeat(3000)}结尾`)], 0);
  await upTo(1);
  await board.stop();
  await board.fold(true);
  expect(calls).toHaveLength(2);
  for (const [, html] of calls) {
    const text = html!.replace(/<[^>]+>/g, "").replaceAll("&lt;", "<").replaceAll("&amp;", "&");
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toEndWith("结尾");
    expect(text).not.toContain("开头");
    expect(text.isWellFormed()).toBe(true);
  }
});

test("waits as long as Telegram asks, and still folds", async () => {
  const at: number[] = [];
  const { calls, upTo, progress: board } = progress((call) => {
    at.push(Date.now());
    return call === 2 || call === 4 ? tooMany(0.1) : undefined;
  });
  board.update([think("一")], 0);
  await upTo(1);
  board.update([think("二")], 0);
  await upTo(3);
  await board.stop();
  await board.fold(true);
  expect(calls.map(([method]) => method)).toEqual(["send", "edit", "edit", "edit", "edit"]);
  expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(99);
  expect(at[4]! - at[3]!).toBeGreaterThanOrEqual(99);
  expect(calls[4]).toEqual(["edit", "<b>💭 思考过程 · N 秒</b>\n<blockquote expandable>二</blockquote>"]);
});

test("folds in spite of a short loss of connection", async () => {
  const { calls, upTo, progress: board } = progress((call) => (call === 2 ? offline : undefined), undefined, 10);
  board.update([think("一")], 0);
  await upTo(1);
  await board.stop();
  await board.fold(true);
  expect(calls.map(([method]) => method)).toEqual(["send", "edit", "edit"]);
});

test("topics of one group wait for each other, and all of them when Telegram asks for a pause", async () => {
  const gate = { opensAt: 0 };
  const first = progress(() => tooMany(0.1), gate);
  const second = progress(undefined, gate);
  first.progress.update([think("一")], 0);
  await first.upTo(1);
  const refused = Date.now();
  second.progress.update([think("二")], 0);
  await second.upTo(1);
  expect(Date.now() - refused).toBeGreaterThanOrEqual(90);
  await Promise.all([first.progress.stop(), second.progress.stop()]);
});

test("the answer does not wait for a change that hangs", async () => {
  const board = new Progress(
    { send: async () => 7, edit: () => new Promise(() => {}), remove: async () => {} },
    { first: 0, silent: 0, every: 5, idle: 10 },
    { opensAt: 0 },
  );
  board.update([think("一")], 0);
  await Bun.sleep(80);
  const before = Date.now();
  await board.stop();
  expect(Date.now() - before).toBeLessThan(1000);
});

test("repeats a request only when Telegram asks for a pause, and not forever", async () => {
  let tries = 0;
  const failing = (error: unknown) =>
    patiently(async () => {
      tries++;
      throw error;
    });
  await expect(failing(tooMany(0))).rejects.toThrow("Too Many");
  expect(tries).toBe(5);
  // Telegram may have received it all the same.
  await expect(failing(offline)).rejects.toThrow("offline");
  expect(tries).toBe(6);
});
