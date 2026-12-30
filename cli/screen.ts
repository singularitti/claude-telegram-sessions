/** Draws the terminal console. Kept apart from input and output so it can be tested. */
import { ago } from "../src/bot.ts";
import { actionsFor, type Confirmation } from "./actions.ts";
import type { BotView, SessionView } from "./bots.ts";
import type { PlanView } from "./plan.ts";
import { botStatus, botTitle, chatsOf, fit, NO_CURRENT, rowsOf, sessionStatus, usageText, wrap, type ChatView, type Row } from "./rows.ts";

export interface ScreenState {
  bots: BotView[];
  /** How much of the account is used. Null for an account without a plan. */
  plan: PlanView | null;
  selected: number;
  message: string;
  /** A question waiting for y or n. */
  confirm: Confirmation | null;
}

const style = (code: number, text: string) => `\x1b[${code}m${text}\x1b[0m`;
export const bold = (text: string) => style(1, text);
export const dim = (text: string) => style(2, text);
export const red = (text: string) => style(31, text);
export const green = (text: string) => style(32, text);
export const yellow = (text: string) => style(33, text);
export const cyan = (text: string) => style(36, text);

function drawBot(bot: BotView, width: number): string {
  const mark = { running: green("●"), starting: yellow("●"), stopped: dim("○") }[bot.state];
  const title = fit(`Bot ${botTitle(bot)}`, Math.floor(width / 2));
  const status = [botStatus(bot), usageText(bot.usage)].filter(Boolean).join(" · ");
  return `${bold(title)}  ${mark} ${fit(status, width - Bun.stringWidth(title) - 4)}`;
}

function drawSession(session: SessionView, width: number, selected: boolean): string {
  const time = session.updatedAt === null ? "" : ago(session.updatedAt);
  const room = Math.max(4, width - 4 - 13 - 1 - 12);
  // Always as wide, so that nothing moves as the numbers change. The title matters more in a narrow window.
  const usage = session.usage && room >= 37 ? `${fit(usageText(session.usage), 24, true)} ` : "";
  const title = fit(session.title, room - Bun.stringWidth(usage), true);
  const line = `    ${fit(sessionStatus(session), 12, true)} ${title} ${usage}${fit(time, 12)}`;
  if (session.answering) return green(line);
  if (selected) return bold(line);
  return session.current || session.waiting ? line : dim(line);
}

/** The name gives way when there is little room, because the settings can cost money. */
function drawChat({ name, model, fast }: ChatView, width: number): string {
  const settings = fit([model, fast?.text].filter(Boolean).join(" · "), Math.floor(width * 0.7));
  if (!settings) return fit(`聊天：${name}`, width);
  const title = fit(`聊天：${name}`, width - 3 - Bun.stringWidth(settings));
  return `${title} · ${fast?.works ? yellow(settings) : dim(settings)}`;
}

/** The list. Headings cannot be selected, so each line says which row it is, if any. */
function drawList(state: ScreenState, width: number): { text: string; row: number | null }[] {
  const lines: { text: string; row: number | null }[] = [];
  let row = 0;
  const add = (draw: (selected: boolean) => string) => {
    const selected = row === state.selected;
    lines.push({ text: (selected ? cyan("▸ ") : "  ") + draw(selected), row: row++ });
  };
  const heading = (text: string) => lines.push({ text, row: null });
  for (const bot of state.bots) {
    if (lines.length > 0) heading("");
    add(() => drawBot(bot, width - 2));
    if (bot.sessions.length === 0) heading(dim(`    ${fit("还没有对话。在 Telegram 里给它发一条消息吧。", width - 4)}`));
    // In the same order as rowsOf.
    for (const chat of chatsOf(bot)) {
      const { current, past } = chat;
      heading(`    ${drawChat(chat, width - 4)}`);
      if (current) add((selected) => drawSession(current, width - 2, selected));
      else heading(dim(`      ${fit(`（${NO_CURRENT}）`, width - 6)}`));
      for (const session of past) add((selected) => drawSession(session, width - 2, selected));
    }
  }
  if (lines.length === 0) heading(`  ${fit("还没有 bot。请先退出，然后运行 bun run setup。", width - 2)}`);
  return lines;
}

/** What is selected and what can be done with it, or the question to answer. */
function drawDetails(state: ScreenState, row: Row | undefined, width: number): string[] {
  if (state.confirm) {
    const { question, detail } = state.confirm;
    return [yellow(fit(question, width)), ...wrap(detail, width), `${bold("y")} 确定   ${bold("其他键")} 取消`];
  }
  if (!row) return ["", "", "", "", ""];
  const { bot, session } = row;
  const what = session ? `${session.current ? "当前对话" : "以前的对话"}“${session.title}”` : `Bot ${botTitle(bot)}`;
  const line = (keys: string, label: string, hint: string) => {
    const text = fit(label, 14, true);
    return `  ${bold(cyan(fit(keys, 9, true)))} ${text}${dim(fit(hint, width - 12 - Bun.stringWidth(text)))}`;
  };
  const lines = [fit(`已选中：${what}`, width)];
  // Opened by Enter, whatever else can be done with it.
  if (session?.id) lines.push(line("Enter", "查看消息", "它收到和发出的消息，以及思考过程"));
  for (const { key, label, hint, main } of actionsFor(row)) lines.push(line(main && !session ? `${key} / Enter` : key, label, hint));
  // The same height for every row, so that the list does not jump.
  while (lines.length < 5) lines.push("");
  return lines;
}

/** A name, a bar and a number per limit, in columns. In a low window only the numbers, on one line. */
function drawPlan({ title, note, meters }: PlanView, width: number, low: boolean): string[] {
  if (low) return [dim(fit(["已用", ...meters.map(({ name, used }) => `${name} ${used}`), note].filter(Boolean).join(" · "), width))];
  const widest = (texts: string[]) => Math.max(0, ...texts.map((text) => Bun.stringWidth(text)));
  const names = widest(meters.map(({ name }) => name));
  const numbers = widest(meters.map(({ used }) => used));
  const room = width - names - numbers - widest(meters.map((meter) => meter.note)) - 8;
  // The words say more than a bar that is too short to read.
  const size = room < 8 ? 0 : Math.min(room, 32);
  const lines = meters.map(({ name, used, percent, level, note }) => {
    const color = { normal: green, high: yellow, critical: red }[level];
    // Only a limit that is reached fills the whole bar.
    const filled = percent === null ? 0 : percent >= 100 ? size : Math.max(0, Math.min(size - 1, Math.round((percent / 100) * size)));
    const bar = percent === null ? " ".repeat(size) : color("━".repeat(filled)) + dim("─".repeat(size - filled));
    const start = `  ${fit(name, names, true)}  ${size > 0 ? `${bar}  ` : ""}${" ".repeat(numbers - Bun.stringWidth(used))}`;
    const left = width - Bun.stringWidth(start) - Bun.stringWidth(used) - 2;
    return `${start}${level === "normal" ? used : color(used)}${left > 1 ? `  ${dim(fit(note, left))}` : ""}`;
  });
  return ["", fit([title, note].filter(Boolean).join(" · "), width), ...lines];
}

export function draw(state: ScreenState, width: number, height: number): string[] {
  const running = state.bots.filter((bot) => bot.state === "running").length;
  const head = [
    bold(fit(`Claude Telegram 控制台 · ${running}/${state.bots.length} 个 bot 运行中`, width)),
    ...(state.plan ? drawPlan(state.plan, width, height < 24) : []),
    "",
  ];
  const foot = [
    dim("─".repeat(width)),
    ...drawDetails(state, rowsOf(state.bots)[state.selected], width),
    fit(state.confirm ? "" : state.message, width),
    dim(fit("↑↓ 选择 · w 打开网页版 · q 退出（bot 会继续运行）", width)),
  ];

  const list = drawList(state, width);
  const room = Math.max(1, height - head.length - foot.length);
  // Keeps the selected row in view.
  const at = list.findIndex((line) => line.row === state.selected);
  const first = Math.max(0, Math.min(at - Math.floor(room / 2), list.length - room));
  const body = list.slice(first, first + room).map((line) => line.text);
  // In a very low window the questions matter more than the title.
  return [...head, ...body, ...foot].slice(-height);
}
