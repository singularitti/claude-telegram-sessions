/** How much of the Claude account's plan is used, for the top of both consoles. */
import { mkdirSync } from "node:fs";
import { ago } from "../src/bot.ts";
import { createGetUsage } from "../src/claude.ts";
import { botNames, botPaths, DEFAULT_BOT } from "../src/config.ts";
import { usageItems, usageTitle, type Usage, type UsageItem } from "../src/usage.ts";

export interface Meter extends UsageItem {
  /** How near the limit is, at the same percentages at which Claude Code warns. */
  level: "normal" | "high" | "critical";
}

export interface PlanView {
  title: string;
  /** Why there are no numbers, or how old they are. */
  note: string;
  meters: Meter[];
}

function meterOf(item: UsageItem): Meter {
  const { percent, note } = item;
  if (percent === null || percent < 75) return { ...item, level: "normal" };
  if (percent < 90) return { ...item, level: "high" };
  // Said in words too, for those who cannot tell the colors apart.
  return { ...item, level: "critical", note: [percent >= 100 ? "已用完" : "快用完了", note].filter(Boolean).join(" · ") };
}

/** Each lookup starts Claude Code for some seconds, though it uses no tokens. */
const EVERY = 5 * 60_000;

/**
 * Returns what is known now, or null for an account without a plan. Being asked also starts the
 * next lookup when it is time, so there are none while nobody looks at a console.
 */
export function createPlan(getUsage: () => Promise<Usage>, clock: () => number = Date.now): () => PlanView | null {
  let usage: Usage | null = null;
  let knownAt = 0;
  let askedAt = -Infinity;
  let loading = false;

  async function load(): Promise<void> {
    loading = true;
    askedAt = clock();
    try {
      const next = await getUsage();
      // Without the limits the lookup failed, and what was known before says more.
      if (next.rate_limits_available && !next.rate_limits) return;
      usage = next;
      knownAt = clock();
    } catch {
      // Shown as unknown, or as old.
    } finally {
      loading = false;
    }
  }

  return () => {
    const now = clock();
    if (!loading && now - askedAt >= EVERY) void load();
    if (!usage) return { title: usageTitle(null), note: loading ? "正在查询…" : "暂时查不到", meters: [] };
    // Such as with an API key.
    if (!usage.rate_limits_available) return null;
    const meters = usageItems(usage, now).map(meterOf);
    const old = now - knownAt > 2 * EVERY ? `${ago(knownAt)}的数据` : "";
    return { title: usageTitle(usage.subscription_type), note: meters.length > 0 ? old : "暂时查不到", meters };
  };
}

/** The same for all bots, because they share the account. */
export const accountPlan = createPlan(() => {
  const { workspace } = botPaths(botNames()[0] ?? DEFAULT_BOT);
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  return createGetUsage({ web: false, workspace })();
});
