/** Reads what was said in a conversation. Shared by the terminal and the web console. */
import { importSessionToStore, type SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { splitAnswer, stepsOf, type Step } from "../src/steps.ts";

/** One message that Claude received, and what came of it. */
export interface Turn {
  prompt: string;
  askedAt: string;
  /** What Claude thought and did before it answered. */
  steps: Step[];
  /** Empty if there is none yet, or if it was stopped. */
  answer: string;
  answeredAt: string;
  /** Whether Claude Code meanwhile replaced what came before with a summary, which is all that Claude still knows of it. */
  compacted: boolean;
}

export const COMPACTED = "对话太长，较早的内容已压缩成摘要，Claude 只记得大意";
export const NO_TRANSCRIPT = "找不到这段对话的记录。Claude Code 会清理 30 天没有用过的对话。";

/** What to show in place of an answer that is not there. */
export const noAnswer = (running: boolean) => (running ? "正在回答…" : "（没有回答，可能是中途停止了）");

function clock(timestamp: string | undefined): string {
  const time = new Date(timestamp ?? "");
  if (Number.isNaN(time.getTime())) return "";
  return time.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

/** Commands of Claude Code itself, and other notes it writes as if they were messages, if the conversation was also opened in a terminal. */
const NOT_A_MESSAGE = /^(<(command-name|local-command-|task-notification)|\[Request interrupted by user)/;

export function turnsOf(entries: SessionStoreEntry[]): Turn[] {
  const turns: Omit<Turn, "answer">[] = [];
  for (const { type, subtype, timestamp, message, ...entry } of entries) {
    // Notes that Claude Code writes for itself.
    if (entry.isSidechain || entry.isMeta || entry.isCompactSummary) continue;
    const { content, model } = (message ?? {}) as { content?: unknown; model?: string };
    if (type === "user") {
      // The results of tools are recorded as messages of the user too, but have no text.
      const prompt = stepsOf(content).map((step) => step.text).join("\n\n");
      if (prompt && !NOT_A_MESSAGE.test(prompt)) turns.push({ prompt, askedAt: clock(timestamp), steps: [], answeredAt: "", compacted: false });
      continue;
    }
    const turn = turns.at(-1);
    if (!turn) continue;
    if (type === "system" && subtype === "compact_boundary") turn.compacted = true;
    // After an answer that was stopped, Claude Code adds one that Claude never gave.
    if (type !== "assistant" || (model === "<synthetic>" && !entry.isApiErrorMessage)) continue;
    turn.steps.push(...stepsOf(content));
    turn.answeredAt = clock(timestamp);
  }
  return turns.map((turn) => {
    const { before, answer } = splitAnswer(turn.steps);
    return { ...turn, steps: before.filter((step) => step.text), answer };
  });
}

/**
 * Null when there is no transcript, because Claude has only just begun or Claude Code has cleaned it up.
 * The SDK can also list messages directly, but leaves out those from before a compaction.
 */
export async function readTranscript(id: string): Promise<Turn[] | null> {
  const entries: SessionStoreEntry[] = [];
  try {
    await importSessionToStore(
      id,
      { append: async (_key, batch) => void entries.push(...batch), load: async () => null },
      { includeSubagents: false },
    );
  } catch (error) {
    if (error instanceof Error && /not found/i.test(error.message)) return null;
    throw error;
  }
  return turnsOf(entries);
}
