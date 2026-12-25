/** An interactive list of all bots and their sessions. Closing it leaves the bots running. */
import { describe } from "../src/bot.ts";
import { botPaths } from "../src/config.ts";
import { endSession, stopAnswer } from "../src/control.ts";
import { deleteSession, startBot, stopBot, viewBots } from "./bots.ts";
import { canDelete, draw, fit, rowId, rowsOf, stopAction, type Row, type ScreenState } from "./screen.ts";

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("The console needs a terminal. Use `bun run status` in scripts.");
  process.exit(1);
}

const state: ScreenState = { bots: await viewBots(), selected: 0, message: "", confirm: null };
let onConfirm: (() => Promise<void>) | null = null;

function render(): void {
  const { columns, rows } = process.stdout;
  const lines = draw(state, columns, rows);
  process.stdout.write(`\x1b[H${lines.map((line) => `${line}\x1b[K`).join("\r\n")}\x1b[J`);
}

let refreshing: Promise<void> | null = null;
function refresh(): Promise<void> {
  refreshing ??= (async () => {
    try {
      const bots = await viewBots();
      // Read after waiting, since the selection may have moved meanwhile.
      const row = rowsOf(state.bots)[state.selected];
      state.bots = bots;
      const rows = rowsOf(bots);
      const same = row ? rows.findIndex((other) => rowId(other) === rowId(row)) : -1;
      state.selected = same >= 0 ? same : Math.max(0, Math.min(state.selected, rows.length - 1));
    } catch (error) {
      state.message = describe(error);
    }
    render();
  })().finally(() => (refreshing = null));
  return refreshing;
}

/** Shows progress, runs the action, then shows how it ended. */
async function run(progress: string, action: () => Promise<string>): Promise<void> {
  state.message = progress;
  render();
  state.message = await action().catch(describe);
  // One refresh may have started before the action took effect.
  await refreshing;
  await refresh();
}

function ask(question: string, action: () => Promise<void>): void {
  state.confirm = question;
  onConfirm = action;
}

function stopSelected(row: Row | undefined): void {
  const action = stopAction(row);
  if (!row || !action) return;
  const { bot, session } = row;
  const { socket } = botPaths(bot.name);
  if (action === "stop-bot") {
    ask(`停止 bot ${bot.name}？正在进行的回答会中断。`, () =>
      run(`正在停止 ${bot.name}…`, async () => ((await stopBot(bot.name)) ? `${bot.name} 已停止。` : `${bot.name} 没能停止。`)),
    );
  } else if (action === "stop-answer") {
    void run("正在停止回答…", async () => ((await stopAnswer(socket, session!.key)) ? "已停止回答。" : "没能停止，bot 可能已退出。"));
  } else {
    ask(`结束对话“${session!.title}”？以后可以用 /resume 恢复。`, () =>
      run("正在结束对话…", async () =>
        (await endSession(socket, session!.key, session!.id!)) ? "对话已结束，下一条消息会开始新对话。" : "没能结束，bot 可能已退出。",
      ),
    );
  }
}

function deleteSelected(row: Row | undefined): void {
  if (!canDelete(row)) return;
  const { bot, session } = row!;
  const { key, id, title, answering } = session!;
  // Short, so that the end of the question fits in a narrow window.
  ask(`${answering ? "中断回答并" : ""}永久删除“${fit(title, 16)}”？工作文件夹也会删除，无法恢复。`, () =>
    run("正在删除对话…", async () => ((await deleteSession(bot.name, key, id!)) ? "对话已永久删除。" : "没能删除，请查看日志。")),
  );
}

function leave(code = 0): never {
  process.stdin.setRawMode(false);
  process.stdout.write("\x1b[?25h\x1b[?1049l");
  process.exit(code);
}

function press(key: string): void {
  if (key === "\x03") leave();
  if (state.confirm) {
    const action = onConfirm;
    state.confirm = null;
    onConfirm = null;
    if (key === "y" || key === "Y") void action?.();
    return render();
  }
  const rows = rowsOf(state.bots);
  const row = rows[state.selected];
  if (key === "q") leave();
  else if (key === "\x1b[A" || key === "k") state.selected = Math.max(0, state.selected - 1);
  else if (key === "\x1b[B" || key === "j") state.selected = Math.min(Math.max(0, rows.length - 1), state.selected + 1);
  else if (key === "x") stopSelected(row);
  else if (key === "d") deleteSelected(row);
  else if (key === "s" && row && !row.session && row.bot.state === "stopped") {
    const { name } = row.bot;
    void run(`正在启动 ${name}…`, async () => {
      const problem = await startBot(name);
      return problem ? `${name} 没能启动：${problem}` : `${name} 已在后台启动。`;
    });
  }
  render();
}

process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data: string) => {
  // Fast typing can deliver several keys at once.
  for (const key of data.match(/\x1b\[[A-D]|[\s\S]/g) ?? []) press(key);
});
process.stdout.on("resize", render);
for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, () => leave());
process.stdout.write("\x1b[?1049h\x1b[?25l");
render();
setInterval(() => void refresh(), 1000);
