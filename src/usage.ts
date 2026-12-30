/** How much of the plan of the signed-in Claude account is used, as `/usage` in Claude Code shows it. */
import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";

export type Usage = Pick<SDKControlGetUsageResponse, "subscription_type" | "rate_limits_available" | "rate_limits">;

interface Window {
  utilization: number | null;
  utilization_precise?: number | null;
  resets_at: string | null;
}

/** Relative, because the computer may be in another time zone than the person asking. */
function until(time: string, now: number): string {
  const minutes = Math.ceil((Date.parse(time) - now) / 60_000);
  if (!(minutes > 0)) return "即将重置";
  const [days, hours, rest] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60), minutes % 60];
  const parts = days > 0 ? [`${days} 天`, hours && `${hours} 小时`] : [hours && `${hours} 小时`, rest && `${rest} 分钟`];
  return `${parts.filter(Boolean).join(" ")}后重置`;
}

export interface UsageItem {
  name: string;
  used: string;
  /** Null for spending without a limit. */
  percent: number | null;
  /** When it resets, or the most that can be spent. Empty when that is not known. */
  note: string;
}

function item(name: string, window: Window | null | undefined, now: number): UsageItem[] {
  if (!window || window.utilization === null) return [];
  // The precise number can be just under 100 when the limit is already reached.
  const used = window.utilization >= 100 ? window.utilization : (window.utilization_precise ?? window.utilization);
  return [{ name, used: `${used}%`, percent: used, note: window.resets_at ? until(window.resets_at, now) : "" }];
}

/** Amounts come in the smallest unit of the currency, such as cents. */
function money(amount: number, currency: string | null | undefined): string {
  const format = new Intl.NumberFormat("en-US", { style: "currency", currency: currency ?? "USD" });
  return format.format(amount / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
}

/** Every limit that is known, and what was spent beyond them. */
export function usageItems({ rate_limits: limits }: Usage, now: number): UsageItem[] {
  if (!limits) return [];
  const items = [
    ...item("5 小时", limits.five_hour, now),
    ...item("每周", limits.seven_day, now),
    ...item("每周 Opus", limits.seven_day_opus, now),
    ...item("每周 Sonnet", limits.seven_day_sonnet, now),
    ...(limits.model_scoped ?? []).flatMap((window) => item(`每周 ${window.display_name}`, window, now)),
  ];
  const extra = limits.extra_usage;
  if (extra?.is_enabled && extra.used_credits !== null) {
    const limit = extra.monthly_limit === null ? "" : `每月上限 ${money(extra.monthly_limit, extra.currency)}`;
    items.push({ name: "usage credits", used: money(extra.used_credits, extra.currency), percent: limit ? extra.utilization : null, note: limit });
  }
  return items;
}

export function usageTitle(plan: string | null): string {
  return `Claude 账号用量${plan ? `（${plan[0]!.toUpperCase()}${plan.slice(1)}）` : ""}`;
}

export function describeUsage(usage: Usage, now = Date.now()): string {
  if (!usage.rate_limits_available) return "当前登录方式没有订阅用量可查，例如使用 API key 时。";
  const items = usageItems(usage, now);
  if (items.length === 0) return "暂时查不到用量，请稍后再试。";
  const lines = items.map(({ name, used, note }) => `${name}：已用 ${used}${note && `，${note}`}`);
  return [usageTitle(usage.subscription_type), "", ...lines].join("\n");
}
