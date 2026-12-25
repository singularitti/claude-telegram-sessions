/** Fast mode: the same model, answering faster, paid from usage credits even with a subscription. */
import type { FastModeDisabledReason, FastModeState, ModelInfo } from "@anthropic-ai/claude-agent-sdk";

export type Model = Pick<ModelInfo, "value" | "resolvedModel" | "displayName" | "supportsFastMode">;

/** How the last answer in fast mode went: fast, or at standard speed and why. */
export type Speed = "fast" | "limited" | "no-credits" | "standard";

/**
 * Dollars per million tokens, for input and output, the cheapest first.
 * From https://code.claude.com/docs/en/fast-mode, December 2026.
 */
const PRICES: readonly (readonly [model: string, input: number, output: number])[] = [
  ["claude-opus-5-5", 8, 40],
  ["claude-opus-5", 10, 50],
  ["claude-fable-5-2", 16, 80],
];

/** Claude Code still lists it as fast, but Anthropic now rejects its fast requests. */
const REMOVED = "claude-opus-4-8";

/** Null stands for the default model. The 1M context variant of a model is not always listed. */
function find(models: Model[], name: string | null | undefined): Model | undefined {
  const by = (id: string) => models.find((model) => model.value === id || model.resolvedModel === id);
  return by(name ?? "default") ?? by((name ?? "default").replace(/\[1m\]$/, ""));
}

const idOf = (model: Model) => model.resolvedModel ?? model.value;

/** Null when it is the default model and Claude Code has not said yet which one that is. */
export function modelName(models: Model[], name: string | null | undefined): string | null {
  const found = find(models, name);
  if (!found) return name ?? null;
  // The default's own name does not say which model it is.
  return models.find((model) => model.value !== "default" && idOf(model) === idOf(found))?.displayName ?? name ?? null;
}

export function supportsFast(models: Model[], name: string | null | undefined): boolean {
  const found = find(models, name);
  return found?.supportsFastMode === true && idOf(found) !== REMOVED;
}

/** The models that can be switched to for fast mode, the cheapest first. */
export function fastModels(models: Model[]): Model[] {
  const rank = (model: Model) => {
    const index = PRICES.findIndex(([id]) => id === idOf(model));
    return index < 0 ? PRICES.length : index;
  };
  return models
    .filter((model) => model.value !== "default" && supportsFast(models, model.value))
    .filter((model, index, all) => all.findIndex((other) => idOf(other) === idOf(model)) === index)
    .sort((a, b) => rank(a) - rank(b));
}

export function fastPrice(models: Model[], name: string | null | undefined): string {
  const found = find(models, name);
  const price = found && PRICES.find(([id]) => id === idOf(found));
  return price ? `每百万 token 输入 $${price[1]}、输出 $${price[2]}` : "价格高于标准速度";
}

/** What keeps a chat that has fast mode on from being fast, if anything is known to. */
export function fastNote(models: Model[], chat: { model: string | null; speed: Speed | null }): string | null {
  // Without the list there is nothing to say about the model.
  if (models.length > 0 && !supportsFast(models, chat.model)) return "当前模型不支持";
  if (chat.speed === "limited") return "上次遇到限流，用了标准速度";
  if (chat.speed === "no-credits") return "credits 不足，上次用了标准速度";
  if (chat.speed === "standard") return "上次用了标准速度";
  return null;
}

/** Works out how an answer in fast mode went from what Claude Code reported about it. */
export function speedOf(report: {
  state?: FastModeState;
  reason?: FastModeDisabledReason;
  /** Whether any part was answered at standard speed. */
  slow: boolean;
  creditsRejected: boolean;
}): Speed {
  if (report.creditsRejected || report.reason === "extra_usage_disabled") return "no-credits";
  if (report.state === "cooldown") return "limited";
  return report.slow || report.state === "off" ? "standard" : "fast";
}
