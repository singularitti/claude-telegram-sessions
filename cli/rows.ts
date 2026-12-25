/** How bots, chats and conversations are arranged and worded. Shared by the terminal and the web console. */
import { ago } from "../src/bot.ts";
import type { BotView, SessionView } from "./bots.ts";

export type Row = { bot: BotView; session: SessionView | null };

/** A chat continues one conversation at a time; the others wait to be resumed. */
export interface ChatView {
  key: string;
  name: string;
  current: SessionView | null;
  past: SessionView[];
}

/** The chat with the latest message comes first. */
export function chatsOf(bot: BotView): ChatView[] {
  const chats = new Map<string, ChatView>();
  for (const session of bot.sessions) {
    const chat = chats.get(session.key) ?? { key: session.key, name: session.chat, current: null, past: [] };
    chats.set(session.key, chat);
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

const segmenter = new Intl.Segmenter();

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
