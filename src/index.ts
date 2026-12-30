import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { COMMANDS, createBot, describe } from "./bot.ts";
import { createDeleteTranscript, createGetAccount, createGetUsage, createRunTurn } from "./claude.ts";
import { botPaths, DEFAULT_BOT, loadConfig, type BotPaths, type Config } from "./config.ts";
import { getStatus, serveControl } from "./control.ts";
import { ChatFiles } from "./files.ts";
import { MemoryFiles } from "./memory.ts";
import { MAC } from "./platform.ts";
import { createRemoveSession } from "./remove.ts";
import { Runner } from "./runner.ts";
import { Store } from "./store.ts";
import { WorkFolders } from "./work.ts";

let paths: BotPaths;
let config: Config;
try {
  paths = botPaths(process.argv[2] ?? DEFAULT_BOT);
  config = loadConfig(paths.config);
} catch (error) {
  console.error(describe(error));
  process.exit(1);
}

if (await getStatus(paths.socket)) {
  console.error("This bot is already running.");
  process.exit(1);
}

mkdirSync(dirname(paths.database), { recursive: true, mode: 0o700 });
mkdirSync(paths.workspace, { recursive: true, mode: 0o700 });

const claude = { web: config.web, workspace: paths.workspace };
const store = new Store(paths.database);
const memory = new MemoryFiles(paths.memory);
const files = new ChatFiles(paths.files);
const work = config.workFolder ? new WorkFolders(config.workFolder, paths.shellSetup, config.domains) : null;
const getAccount = createGetAccount(claude, ({ models }) => store.setModels(models));
const runner = new Runner(store, memory, files, work, createRunTurn(claude, getAccount, work), config);
const removeSession = createRemoveSession({
  store,
  files,
  work,
  deleteTranscript: createDeleteTranscript(),
  stopAndWait: (key) => runner.stopAndWait(key),
});
const { bot, settled } = createBot({
  config,
  store,
  memory,
  files,
  work,
  runner,
  download,
  removeSession,
  listModels: async () => (await getAccount()).models,
  getUsage: createGetUsage(claude),
});

/** Fetches a file from Telegram. The address holds the token, so it must not end up in an error. */
async function download(fileId: string): Promise<Uint8Array> {
  const { file_path: path } = await bot.api.getFile(fileId);
  const response = await fetch(`https://api.telegram.org/file/bot${config.token}/${path}`, {
    signal: AbortSignal.timeout(120_000),
  }).catch(() => null);
  if (!response?.ok) throw new Error(`Telegram did not send the file (${response?.status ?? "no connection"})`);
  return response.bytes();
}

const startedAt = Date.now();
let online = false;
const control = serveControl(paths.socket, {
  status: () => ({ online, pid: process.pid, startedAt, model: config.model ?? null, activity: runner.active() }),
  stop: (key) => void runner.stop(key),
  end: (key, sessionId) => {
    runner.stop(key);
    if (store.chat(key).sessionId === sessionId) store.clearSession(key);
  },
  resume: (key, sessionId) => {
    if (!store.switchSession(key, sessionId)) return false;
    runner.stop(key);
    return true;
  },
  fast: (key, on, model) => store.setFast(key, on, model),
  remove: removeSession,
  shutdown: () => void shutdown(0),
});

let stopping = false;
async function shutdown(code: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  online = false;
  runner.stopAll();
  // Telegram may be unreachable, so do not wait for it forever.
  await Promise.race([Promise.all([bot.stop().catch(() => {}), settled()]), Bun.sleep(5000)]);
  control.stop();
  store.close();
  process.exit(code);
}
process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));
// Closing the terminal window of a bot in the foreground.
process.on("SIGHUP", () => void shutdown(0));

// It ends by itself when this process does.
if (config.keepAwake && MAC) Bun.spawn(["/usr/bin/caffeinate", "-i", "-w", String(process.pid)]);

try {
  await bot.init();
  store.setName("bot", `@${bot.botInfo.username}`);
  await bot.api.setMyCommands(COMMANDS);
  await bot.start({
    onStart: () => {
      online = true;
      console.log("Bot is running.");
      // The console shows model names from this, and the first answer comes sooner.
      getAccount().catch((error) => console.error("Could not list the models:", describe(error)));
    },
  });
} catch (error) {
  if (!stopping) {
    console.error("Bot stopped:", describe(error));
    if (/409/.test(describe(error))) console.error("Another program is using this bot token.");
  }
  await shutdown(1);
}
