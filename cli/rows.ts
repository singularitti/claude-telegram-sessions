/** How bots, chats and conversations are arranged and worded. Shared by the terminal and the web console. */
import { ago } from "../src/bot.ts";
import { fastNote, modelName } from "../src/fast.ts";
import type { BotView, SessionView } from "./bots.ts";
import type { Usage } from "./usage.ts";

export type Row = { bot: BotView; session: SessionView | null };

/** A chat continues one conversation at a time; the others wait to be resumed. */
export interface ChatView {
  key: string;
  name: string;
  current: SessionView | null;
  past: SessionView[];
  model: string | null;
  /** Null when fast mode is off. */
  fast: { text: string; works: boolean } | null;
}

function fastOf(bot: BotView, key: string): ChatView["fast"] {
  const chat = bot.chats.get(key);
  if (!chat?.fast) return null;
  const note = fastNote(bot.models, chat);
  return { text: `↯ 快速${note ? `（${note}）` : ""}`, works: !note };
}

/** The chat with the latest message comes first. */
export function chatsOf(bot: BotView): ChatView[] {
  const chats = new Map<string, ChatView>();
  for (const session of bot.sessions) {
    const { key } = session;
    const chat = chats.get(key) ?? {
      key,
      name: session.chat,
      current: null,
      past: [],
      model: modelName(bot.models, bot.chats.get(key)?.model),
      fast: fastOf(bot, key),
    };
    chats.set(key, chat);
    if (session.current) chat.current = session;
    else chat.past.push(session);
  }
  // A conversation that has only just begun has no time yet.
  const time = (session: SessionView) => session.updatedAt ?? Infinity;
  const latest = ({ current, past }: ChatView) => Math.max(...[...(current ? [current] : []), ...past].map(time));
  for (const chat of chats.values()) chat.past.sort((a, b) => time(b) - time(a));
  return [...chats.values()].sort((a, b) => (latest(a) === latest(b) ? 0 : latest(b) - latest(a)));
}

export function rowsOf(bots: BotView[]): Row[] {
  return bots.flatMap((bot) => [
    { bot, session: null },
    ...chatsOf(bot).flatMap(({ current, past }) => [...(current ? [current] : []), ...past].map((session) => ({ bot, session }))),
  ]);
}

/** Identifies a row across refreshes, which may reorder the list. */
export function rowId({ bot, session }: Row): string {
  return session ? `${bot.name}/${session.key}/${session.id ?? "new"}` : bot.name;
}

export const NO_CURRENT = "没有当前对话，下一条消息会开始新对话";

export function botTitle(bot: BotView): string {
  return bot.username ? `${bot.username}（${bot.name}）` : bot.name;
}

export function botStatus(bot: BotView): string {
  const state = {
    running: `运行中 · ${ago(bot.startedAt ?? Date.now())}启动`,
    starting: bot.problem ? "未能启动，会自动重试" : "正在连接",
    stopped: "已停止",
  }[bot.state];
  return bot.problem ? `${state}：${bot.problem}` : state;
}

export function sessionStatus({ answering, waiting, current }: SessionView): string {
  if (answering) return waiting ? `正在回答 +${waiting}` : "正在回答";
  if (waiting) return `排队 ${waiting} 条`;
  return current ? "当前" : "以前";
}

/** Empty when it is not known. */
export function usageText(usage: Usage | null): string {
  if (!usage) return "";
  const megabytes = usage.memory / 1024 ** 2;
  const memory = megabytes < 1000 ? `${Math.round(megabytes)} MB` : `${(megabytes / 1024).toFixed(1)} GB`;
  return [usage.cpu === null ? "" : `CPU ${Math.round(usage.cpu)}%`, `内存 ${memory}`].filter(Boolean).join(" · ");
}

const segmenter = new Intl.Segmenter();

/** Breaks text into lines of at most the given width in terminal columns. Only control characters are lost, and spaces where a line ends. */
export function wrap(text: string, width: number): string[] {
  return text.split("\n").flatMap((paragraph) => {
    const lines = [""];
    for (const { segment } of segmenter.segment(paragraph.replaceAll("\t", "    ").replace(/\p{C}/gu, ""))) {
      const line = lines.pop()!;
      if (Bun.stringWidth(line + segment) <= width) {
        lines.push(line + segment);
        continue;
      }
      // Keeps a word such as "hello" whole if it began on this line. Chinese can break anywhere.
      const word = (/^[!-~]$/.test(segment) && /[^!-~]([!-~]+)$/.exec(line)?.[1]) || "";
      lines.push(line.slice(0, line.length - word.length), word + segment.trim());
    }
    return lines;
  });
}

/** Cuts text to a width in terminal columns. Names and titles come from chats, so control characters go. */
export function fit(text: string, width: number, pad = false): string {
  const clean = text.replace(/\s+/g, " ").replace(/\p{C}/gu, "");
  let result = clean;
  if (Bun.stringWidth(clean) > width) {
    result = "";
    let used = 0;
    for (const { segment } of segmenter.segment(clean)) {
      const size = Bun.stringWidth(segment);
      if (used + size > width - 1) break;
      result += segment;
      used += size;
    }
    if (width > 0) result += "…";
  }
  return pad ? result + " ".repeat(Math.max(0, width - Bun.stringWidth(result))) : result;
}
