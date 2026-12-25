/** Draws the console. Kept apart from input and output so it can be tested. */
import { ago } from "../src/bot.ts";
import type { BotView, SessionView } from "./bots.ts";

export type Row = { bot: BotView; session: SessionView | null };

/** What the x key does to a row, decided from what the user can see. */
export type StopAction = "stop-bot" | "stop-answer" | "end-session" | null;

export interface ScreenState {
  bots: BotView[];
  selected: number;
  message: string;
  /** A question waiting for y or n. */
  confirm: string | null;
}

const style = (code: number, text: string) => `\x1b[${code}m${text}\x1b[0m`;
const dim = (text: string) => style(2, text);
const green = (text: string) => style(32, text);
const yellow = (text: string) => style(33, text);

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

export function rowsOf(bots: BotView[]): Row[] {
  return bots.flatMap((bot) => [{ bot, session: null }, ...bot.sessions.map((session) => ({ bot, session }))]);
}

/** Identifies a row across refreshes, which may reorder the list. */
export function rowId({ bot, session }: Row): string {
  return session ? `${bot.name}/${session.key}/${session.id ?? "new"}` : bot.name;
}

export function stopAction(row: Row | undefined): StopAction {
  if (!row) return null;
  if (!row.session) return row.bot.state === "stopped" ? null : "stop-bot";
  if (row.bot.state !== "running") return null;
  if (row.session.answering || row.session.waiting > 0) return "stop-answer";
  return row.session.current && row.session.id ? "end-session" : null;
}

/** Not while the bot is connecting, because it may not answer yet. */
export function canDelete(row: Row | undefined): boolean {
  return !!row?.session?.id && row.bot.state !== "starting";
}

function drawBot(bot: BotView, width: number): string {
  const label = bot.username ? `${bot.name} (${bot.username})` : bot.name;
  const [mark, state] = {
    running: [green("●"), `运行中 · ${ago(bot.startedAt ?? Date.now())}启动`],
    starting: [yellow("●"), bot.problem ? "未能启动，会自动重试" : "正在连接"],
    stopped: [dim("○"), "已停止"],
  }[bot.state] as [string, string];
  const text = `${fit(label, 34)}  ${state}${bot.problem ? `：${bot.problem}` : ""}`;
  return `${mark} ${style(1, fit(text, width - 2))}`;
}

function drawSession(session: SessionView, width: number): string {
  const state = session.answering
    ? `正在回答${session.waiting ? ` +${session.waiting}` : ""}`
    : session.waiting
      ? `排队 ${session.waiting}`
      : session.current
        ? "当前"
        : "历史";
  const time = session.updatedAt === null ? "" : ago(session.updatedAt);
  const chat = Math.min(20, Math.max(8, Math.floor(width / 5)));
  const title = Math.max(4, width - 4 - 14 - chat - 2 - 13);
  const line = `    ${fit(state, 14, true)}${fit(session.chat, chat, true)}  ${fit(session.title, title, true)} ${fit(time, 12)}`;
  if (session.answering) return green(line);
  return session.current || session.waiting ? line : dim(line);
}

export function draw(state: ScreenState, width: number, height: number): string[] {
  const rows = rowsOf(state.bots);
  const room = Math.max(1, height - 5);
  // Keeps the selected row in view.
  const first = Math.max(0, Math.min(state.selected - Math.floor(room / 2), rows.length - room));
  const body = rows.slice(first, first + room).map((row, index) => {
    const pointer = first + index === state.selected ? style(36, "▸ ") : "  ";
    return pointer + (row.session ? drawSession(row.session, width - 2) : drawBot(row.bot, width - 2));
  });
  if (rows.length === 0) body.push("  还没有 bot。请先退出，然后运行 bun run setup。");

  const row = rows[state.selected];
  const keys = ["↑↓ 选择"];
  if (row && !row.session && row.bot.state === "stopped") keys.push("s 启动 bot");
  const stop = stopAction(row);
  if (stop) keys.push({ "stop-bot": "x 停止 bot", "stop-answer": "x 停止回答", "end-session": "x 结束对话" }[stop]);
  if (canDelete(row)) keys.push("d 删除对话");
  keys.push("q 退出控制台");

  const running = state.bots.filter((bot) => bot.state === "running").length;
  return [
    style(1, fit(`Claude Telegram 控制台 · ${running}/${state.bots.length} 个 bot 运行中`, width)),
    "",
    ...body,
    "",
    state.confirm ? yellow(fit(`${state.confirm} (y/n)`, width)) : fit(state.message, width),
    dim(fit(keys.join(" · "), width)),
  ];
}
