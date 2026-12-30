/** An interactive list of all bots and their conversations. Closing it leaves the bots running. */
import { describe } from "../src/bot.ts";
import { actionsFor, type Action } from "./actions.ts";
import { viewBots } from "./bots.ts";
import { accountPlan } from "./plan.ts";
import { Reader } from "./reader.ts";
import { rowId, rowsOf, type Row } from "./rows.ts";
import { draw, type ScreenState } from "./screen.ts";
import { readTranscript } from "./transcript.ts";
import { MAC } from "../src/platform.ts";
import { openInBrowser, serveWeb, type Web } from "./web.ts";

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("The console needs a terminal. Use `bun run status` in scripts.");
  process.exit(1);
}

const state: ScreenState = { bots: await viewBots(), plan: accountPlan(), selected: 0, message: "", confirm: null };
let onConfirm: (() => Promise<void>) | null = null;
/** The conversation whose messages are shown instead of the list. */
let open: { row: string; reader: Reader } | null = null;

function render(): void {
  const { columns, rows } = process.stdout;
  const lines = open ? open.reader.draw(columns, rows) : draw(state, columns, rows);
  // Each row is cleared before it is written. After a full row, clearing the rest would erase its last character in some terminals.
  process.stdout.write(`\x1b[H${Array.from({ length: rows }, (_, row) => `\x1b[K${lines[row] ?? ""}`).join("\r\n")}`);
}

let refreshing: Promise<void> | null = null;
function refresh(): Promise<void> {
  refreshing ??= (async () => {
    try {
      const bots = await viewBots();
      // Read after waiting, since the selection may have moved meanwhile.
      const row = rowsOf(state.bots)[state.selected];
      state.bots = bots;
      state.plan = accountPlan();
      const rows = rowsOf(bots);
      const same = row ? rows.findIndex((other) => rowId(other) === rowId(row)) : -1;
      state.selected = same >= 0 ? same : Math.max(0, Math.min(state.selected, rows.length - 1));
      await reread(rows);
    } catch (error) {
      state.message = describe(error);
    }
    render();
  })().finally(() => (refreshing = null));
  return refreshing;
}

async function read(row: Row): Promise<void> {
  if (!row.session?.id) return;
  try {
    const turns = await readTranscript(row.session.id);
    open = { row: rowId(row), reader: new Reader(row.session, turns) };
  } catch (error) {
    state.message = describe(error);
  }
  render();
}

async function reread(rows: Row[]): Promise<void> {
  if (!open) return;
  const { row: id, reader } = open;
  const session = rows.find((row) => rowId(row) === id)?.session;
  if (session?.id) return reader.update(session, await readTranscript(session.id));
  open = null;
  state.message = "这段对话已经不在了。";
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
  if (!MAC) {
    state.message = "这台电脑上不能自动打开网页版。请另开一个终端运行 bun run web，再打开它给出的链接。";
    return;
  }
  // Closes with the console.
  web ??= serveWeb(undefined, undefined, undefined, accountPlan);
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
  if (open) {
    if (["q", "\x1b", "\x1b[D"].includes(key)) open = null;
    else open.reader.press(key);
    return render();
  }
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
  else if (key === "\r" && row?.session) void read(row);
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
  for (const key of data.match(/\x1b\[[\d;]*[A-Za-z~]|[\s\S]/g) ?? []) press(key);
});
process.stdout.on("resize", render);
for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, () => leave());
process.stdout.write("\x1b[?1049h\x1b[?25l");
render();
setInterval(() => void refresh(), 1000);
