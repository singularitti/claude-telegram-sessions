import { expect, test } from "bun:test";
import type { BotView, SessionView } from "../cli/bots.ts";
import { usageText } from "../cli/rows.ts";
import { draw } from "../cli/screen.ts";
import { measure, parseProcesses, parseStat, readUsage, type Usage } from "../cli/usage.ts";
import { serveWeb } from "../cli/web.ts";

const A = "77e39d0a-7403-4c27-a094-021bdafde237";
const B = "a9a791fb-840d-480f-9f17-821053f6ce82";
const MB = 1024 ** 2;

const ps = (time: string) => `
   10     1  102400   0:05.00 bun src/index.ts work
   11    10  204800   ${time} claude --verbose --session-id=${A}
   12    11    1024   1:01.50 /bin/zsh -c grep -- --resume=${B}
   13    10   51200   0:01.00 claude --resume ${B} --model x
   14    10    1024 1-02:00:03 caffeinate --resume=${B}x
   99     1  999999   9:00.00 claude --resume=${B}
`;

test("reads the processes and the conversation each was started for", () => {
  const processes = parseProcesses(`${ps("0:02.25")}\nnot a process`);
  expect([...processes.keys()]).toEqual([10, 11, 12, 13, 14, 99]);
  expect(processes.get(11)).toEqual({ parent: 10, memory: 200 * MB, seconds: 2.25, session: A });
  expect(processes.get(12)!.seconds).toBe(61.5);
  expect(processes.get(13)!.session).toBe(B);
  expect(processes.get(14)).toMatchObject({ seconds: 93_603, session: null });
  expect(parseStat("12 (a) b (c) S 1 12 12 0 -1 4194304 100 0 0 0 250 50 0 0 20 0 1 0 100")).toBe(3);
});

test("adds up what a bot and each of its answers use", () => {
  const before = { at: 1000, processes: parseProcesses(ps("0:02.00")) };
  before.processes.delete(13);
  const now = { at: 3000, processes: parseProcesses(ps("0:03.00")) };
  const { total, sessions } = measure(now, before, 10)!;
  // One second of two, and a process that began meanwhile.
  expect(total).toEqual({ cpu: 100, memory: 352 * MB });
  // A command belongs to the conversation that ran it, whatever its text says.
  expect(sessions).toEqual(new Map([[A, { cpu: 50, memory: 201 * MB }], [B, { cpu: 50, memory: 50 * MB }]]));

  expect(measure(now, null, 10)!.total.cpu).toBeNull();
  expect(measure(now, before, 5)).toBeNull();
});

test("measures real processes", async () => {
  const child = Bun.spawn(["/bin/sh", "-c", "while :; do :; done", "sh", `--session-id=${A}`]);
  try {
    const first = (await readUsage(process.pid))!;
    expect(first.total.memory).toBeGreaterThan(10 * MB);
    expect(first.sessions.get(A)!.memory).toBeGreaterThan(0);
    await Bun.sleep(1000);
    const { total, sessions } = (await readUsage(process.pid))!;
    expect(sessions.get(A)!.cpu).toBeGreaterThan(5);
    expect(total.cpu!).toBeGreaterThanOrEqual(sessions.get(A)!.cpu!);
    expect(total.memory).toBeGreaterThan(sessions.get(A)!.memory);
  } finally {
    child.kill();
  }
});

test("both consoles show it for the bot and for answers in progress", async () => {
  const usage = (cpu: number | null, memory: number): Usage => ({ cpu, memory: memory * MB });
  expect([null, usage(null, 350.4), usage(8.6, 1536)].map(usageText)).toEqual(["", "内存 350 MB", "CPU 9% · 内存 1.5 GB"]);

  const session = { key: "1", chat: "Chat", id: "s1", title: "标题很长的对话".repeat(9), updatedAt: Date.now(), current: true, answering: true, waiting: 0, usage: usage(100, 350) } as SessionView;
  const idle = { ...session, id: "old", current: false, answering: false, usage: null };
  const bot = { name: "work", username: "@b", state: "running", startedAt: Date.now(), problem: null, usage: usage(112, 480), sessions: [session, idle], chats: new Map(), models: [] } as BotView;
  for (const width of [30, 60, 68, 69, 80, 200]) {
    const lines = draw({ bots: [bot], plan: null, selected: 0, message: "", confirm: null }, width, 40).map((line) => Bun.stripANSI(line));
    for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
    if (width < 80) continue;
    expect(lines.find((line) => line.includes("运行中 ·"))).toContain("CPU 112% · 内存 480 MB");
    expect(lines.find((line) => line.includes("正在回答"))).toContain("CPU 100% · 内存 350 MB");
    expect(lines.find((line) => line.includes("以前"))).not.toContain("内存");
  }

  const web = serveWeb(async () => [bot]);
  const { origin, hash } = new URL(web.url);
  const list = (await (await fetch(`${origin}/api/bots`, { headers: { "x-secret": hash.slice(1) } })).json()) as any;
  web.stop();
  expect(list.bots[0]).toMatchObject({
    usage: "CPU 112% · 内存 480 MB",
    chats: [{ current: { usage: "CPU 100% · 内存 350 MB" }, past: [{ usage: "" }] }],
  });
});
