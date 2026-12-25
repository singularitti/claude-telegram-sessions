/** An interactive list of all bots and their conversations. Closing it leaves the bots running. */
import { describe } from "../src/bot.ts";
import { actionsFor, type Action } from "./actions.ts";
import { viewBots } from "./bots.ts";
import { rowId, rowsOf } from "./rows.ts";
import { draw, type ScreenState } from "./screen.ts";
import { openInBrowser, serveWeb, type Web } from "./web.ts";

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

function perform(action: Action): void {
  const start = () => run(action.progress, action.run);
  if (!action.confirm) return void start();
  state.confirm = action.confirm;
  onConfirm = start;
}

let web: Web | null = null;
function openWeb(): void {
  // Closes with the console.
  web ??= serveWeb();
  openInBrowser(web.url);
  state.message = "网页版已在浏览器打开。退出控制台后，网页版也会关闭。";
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
  else if (key === "w") openWeb();
  else if (row) {
    const action = actionsFor(row).find((action) => action.key === key || (action.main && key === "\r"));
    if (action) perform(action);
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
