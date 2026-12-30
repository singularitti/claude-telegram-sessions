import { expect, test } from "bun:test";
import { createPlan, type PlanView } from "../cli/plan.ts";
import { draw } from "../cli/screen.ts";
import { serveWeb } from "../cli/web.ts";
import { describeUsage, type Usage } from "../src/usage.ts";

const now = Date.parse("2026-12-30T10:00:00Z");
const usage = (limits: Usage["rate_limits"]): Usage => ({ subscription_type: "team", rate_limits_available: true, rate_limits: limits });

test("lists every limit that the account has, and when it resets", () => {
  const text = describeUsage(
    usage({
      five_hour: { utilization: 3, utilization_precise: 2.2, resets_at: "2026-12-30T12:40:00+00:00" },
      seven_day: { utilization: 100, utilization_precise: 99.9, resets_at: "2027-01-05T03:00:00+00:00" },
      seven_day_opus: null,
      model_scoped: [{ display_name: "Fable", utilization: 0, resets_at: "2026-12-30T09:59:00+00:00" }],
      extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1234, utilization: 25, currency: "USD" },
    }),
    now,
  );
  expect(text.split("\n")).toEqual([
    "Claude 账号用量（Team）",
    "",
    "5 小时：已用 2.2%，2 小时 40 分钟后重置",
    "每周：已用 100%，5 天 17 小时后重置",
    "每周 Fable：已用 0%，即将重置",
    "usage credits：已用 $12.34，每月上限 $50.00",
  ]);
});

test("counts credits in the smallest unit of their currency", () => {
  const spent = (currency: string) =>
    describeUsage(usage({ extra_usage: { is_enabled: true, monthly_limit: null, used_credits: 1234, utilization: null, currency } }), now);
  expect(spent("EUR")).toContain("€12.34");
  expect(spent("JPY")).toContain("¥1,234");
});

test("says when there is nothing to show", () => {
  expect(describeUsage(usage(null), now)).toContain("稍后再试");
  expect(describeUsage({ subscription_type: null, rate_limits_available: false, rate_limits: null }, now)).toContain("API key");
});

const weekly = "2027-01-05T03:00:00+00:00";
const known = usage({
  five_hour: { utilization: 2, resets_at: "2026-12-30T12:40:00+00:00" },
  seven_day: { utilization: 1, resets_at: weekly },
  model_scoped: [{ display_name: "Fable", utilization: 0, resets_at: weekly }],
});
const shownAs: PlanView = {
  title: "Claude 账号用量（Team）",
  note: "",
  meters: [
    { name: "5 小时", used: "2%", percent: 2, note: "2 小时 40 分钟后重置", level: "normal" },
    { name: "每周", used: "1%", percent: 1, note: "5 天 17 小时后重置", level: "normal" },
    { name: "每周 Fable", used: "0%", percent: 0, note: "5 天 17 小时后重置", level: "normal" },
  ],
};

test("the consoles look the usage up every five minutes, and keep the last answer if that fails", async () => {
  let time = now;
  let asked = 0;
  let next = async () => usage(null);
  const plan = createPlan(() => (asked++, next()), () => time);
  const later = async (minutes: number) => {
    time += minutes * 60_000;
    plan();
    await Bun.sleep(0);
    return plan();
  };
  expect(plan()?.note).toContain("正在查询");
  expect((await later(0))?.note).toContain("查不到");
  await later(4);
  expect(asked).toBe(1);

  time = now;
  next = async () => known;
  const fresh = createPlan(() => (asked++, next()), () => time);
  fresh();
  await Bun.sleep(0);
  expect(fresh()).toEqual(shownAs);
  expect(asked).toBe(2);
  next = async () => Promise.reject(new Error("no"));
  time = now + 11 * 60_000;
  fresh();
  await Bun.sleep(0);
  expect(asked).toBe(3);
  expect(fresh()?.meters).toHaveLength(3);
  expect(fresh()?.note).toEndWith("的数据");

  const none = createPlan(async () => ({ subscription_type: null, rate_limits_available: false, rate_limits: null }));
  none();
  await Bun.sleep(0);
  expect(none()).toBeNull();
});

test("says in words when a limit is nearly or fully used", async () => {
  const window = (utilization: number) => ({ utilization, resets_at: null });
  const plan = createPlan(async () => usage({ five_hour: window(74), seven_day: window(75), seven_day_opus: window(90), seven_day_sonnet: window(100) }));
  plan();
  await Bun.sleep(0);
  expect(plan()?.meters.map(({ level, note }) => [level, note])).toEqual([["normal", ""], ["high", ""], ["critical", "快用完了"], ["critical", "已用完"]]);
});

test("the terminal console lines the limits up, and leaves out what does not fit", () => {
  const screen = (plan: PlanView, width: number, height = 24) => {
    const lines = draw({ bots: [], plan, selected: 0, message: "", confirm: null }, width, height).map((line) => Bun.stripANSI(line));
    for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
    return lines;
  };
  const wide = screen(shownAs, 80);
  expect(wide.slice(1, 7)).toEqual([
    "",
    "Claude 账号用量（Team）",
    `  5 小时      ━${"─".repeat(31)}  2%  2 小时 40 分钟后重置`,
    `  每周        ${"─".repeat(32)}  1%  5 天 17 小时后重置`,
    `  每周 Fable  ${"─".repeat(32)}  0%  5 天 17 小时后重置`,
    "",
  ]);
  expect(screen(shownAs, 40)[3]).toBe("  5 小时      2%  2 小时 40 分钟后重置");
  screen(shownAs, 20);
  expect(screen(shownAs, 80, 20)[1]).toBe("已用 · 5 小时 2% · 每周 1% · 每周 Fable 0%");

  // Only a limit that is reached fills the bar.
  const bar = (percent: number) => screen({ ...shownAs, meters: [{ ...shownAs.meters[0]!, percent }] }, 80)[3]!;
  expect([99.9, 100].map((percent) => bar(percent).includes("─"))).toEqual([true, false]);
});

test("the web console gets the usage", async () => {
  const web = serveWeb(async () => [], undefined, undefined, () => shownAs);
  const { origin, hash } = new URL(web.url);
  const list = await (await fetch(`${origin}/api/bots`, { headers: { "x-secret": hash.slice(1) } })).json();
  web.stop();
  expect(list).toMatchObject({ plan: shownAs });
});
