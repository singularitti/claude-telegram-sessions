/** Starts, stops and inspects bots. Shared by the commands and the console. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe } from "../src/bot.ts";
import { botNames, botPaths, loadConfig, projectFolder, type BotPaths } from "../src/config.ts";
import { createDeleteTranscript } from "../src/claude.ts";
import { getStatus, removeSession, requestShutdown, resumeSession, setFast } from "../src/control.ts";
import type { Model, Speed } from "../src/fast.ts";
import { ChatFiles } from "../src/files.ts";
import { createRemoveSession } from "../src/remove.ts";
import { Store } from "../src/store.ts";
import { WorkFolders } from "../src/work.ts";

export interface SessionView {
  key: string;
  chat: string;
  /** Null for a conversation that Claude has not opened yet. */
  id: string | null;
  title: string;
  updatedAt: number | null;
  /** Whether the chat's next message continues this session. */
  current: boolean;
  answering: boolean;
  waiting: number;
}

/** What applies to every conversation of a chat. */
export interface ChatSettings {
  /** Null for the default of Claude Code. */
  model: string | null;
  fast: boolean;
  /** How the last answer in fast mode went. */
  speed: Speed | null;
}

export interface BotView {
  name: string;
  username: string | null;
  state: "running" | "starting" | "stopped";
  startedAt: number | null;
  /** Why the bot is not running, when that is not on purpose. */
  problem: string | null;
  sessions: SessionView[];
  /** The settings of every chat that has a conversation. */
  chats: Map<string, ChatSettings>;
  /** Empty until the bot has asked Claude Code for them. */
  models: Model[];
}

const DOMAIN = `gui/${process.getuid!()}`;
const target = (name: string) => `${DOMAIN}/claude-telegram-sessions.${name}`;
const launchctl = (...args: string[]) => Bun.spawnSync(["launchctl", ...args]);
const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Settings from the shell that the bot also needs, since launchd does not pass them on. */
const ENV_KEYS = ["CLAUDE_TELEGRAM_HOME", "CLAUDE_CONFIG_DIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"];

export function plist(
  name: string,
  log: string,
  root = resolve(import.meta.dir, ".."),
  bun = process.execPath,
  env: Record<string, string | undefined> = process.env,
): string {
  const variables = ENV_KEYS.filter((key) => env[key]).map(
    (key) => `    <key>${key}</key><string>${xml(env[key]!)}</string>\n`,
  );
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>claude-telegram-sessions.${name}</string>
  <key>ProgramArguments</key>
  <array>
${[bun, join(root, "src/index.ts"), name].map((part) => `    <string>${xml(part)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${variables.join("")}  </dict>
  <key>WorkingDirectory</key><string>${xml(root)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ExitTimeOut</key><integer>15</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

const isLoaded = (name: string) => launchctl("print", target(name)).exitCode === 0;

function lastLogLine(log: string): string | null {
  if (!existsSync(log)) return null;
  return readFileSync(log, "utf8").trimEnd().split("\n").at(-1)?.slice(0, 300) || null;
}

/**
 * Runs the bot in the background. macOS starts agents at login only from
 * ~/Library/LaunchAgents; this one lives elsewhere, so it runs until it is
 * stopped or the user logs out, and is restarted only if it crashes.
 * Returns what went wrong, or null.
 */
export async function startBot(name: string): Promise<string | null> {
  const paths = botPaths(name);
  try {
    loadConfig(paths.config);
  } catch (error) {
    return describe(error);
  }
  if (await getStatus(paths.socket)) return null;
  await unload(name);

  mkdirSync(dirname(paths.plist), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(paths.log), { recursive: true });
  writeFileSync(paths.log, "", { mode: 0o600 });
  writeFileSync(paths.plist, plist(name, paths.log), { mode: 0o600 });
  const result = launchctl("bootstrap", DOMAIN, paths.plist);
  return result.exitCode === 0 ? null : `launchctl: ${result.stderr.toString().trim()}`;
}

/** Waits until the bot is connected to Telegram. Returns what went wrong, or null. */
export async function waitUntilOnline(name: string, seconds = 20): Promise<string | null> {
  const paths = botPaths(name);
  for (let i = 0; i < seconds * 4; i++) {
    if ((await getStatus(paths.socket))?.online) return null;
    const line = lastLogLine(paths.log);
    if (line && line !== "Bot is running.") return line;
    await Bun.sleep(250);
  }
  return "It has not connected to Telegram yet.";
}

async function unload(name: string): Promise<void> {
  if (!isLoaded(name)) return;
  launchctl("bootout", target(name));
  // bootout returns before the old process has finished shutting down.
  for (let i = 0; i < 80 && isLoaded(name); i++) await Bun.sleep(250);
}

/** Stops a bot, however it was started. Returns whether it is stopped. */
export async function stopBot(name: string): Promise<boolean> {
  const { socket } = botPaths(name);
  await unload(name);
  if (await getStatus(socket)) {
    await requestShutdown(socket);
    for (let i = 0; i < 40 && (await getStatus(socket)); i++) await Bun.sleep(250);
  }
  return (await getStatus(socket)) === null;
}

function fallbackName(key: string): string {
  return key.startsWith("-") ? "群聊" : "私聊";
}

export async function viewBot(name: string): Promise<BotView> {
  const paths = botPaths(name);
  const status = await getStatus(paths.socket);
  const view: BotView = {
    name,
    username: null,
    state: status?.online ? "running" : status || isLoaded(name) ? "starting" : "stopped",
    startedAt: status?.startedAt ?? null,
    problem: null,
    sessions: [],
    chats: new Map(),
    models: [],
  };
  let model = status?.model ?? null;
  if (view.state === "starting" && !status) view.problem = lastLogLine(paths.log);
  if (view.state === "stopped") {
    try {
      model = loadConfig(paths.config).model ?? null;
    } catch (error) {
      view.problem = describe(error);
    }
  }
  if (existsSync(paths.database)) readSessions(view, paths, status?.activity ?? [], model);
  return view;
}

function readSessions(
  view: BotView,
  paths: BotPaths,
  activity: { key: string; answering: boolean; waiting: number }[],
  defaultModel: string | null,
): void {
  const store = new Store(paths.database);
  try {
    view.username = store.name("bot");
    const chat = (key: string) => store.name(key) ?? fallbackName(key);
    const busy = new Map(activity.map((item) => [item.key, item]));
    view.sessions = store.allSessions().map(({ key, id, title, updatedAt, current }) => {
      const item = current ? busy.get(key) : undefined;
      if (item) busy.delete(key);
      const { answering, waiting } = item ?? { answering: false, waiting: 0 };
      return { key, chat: chat(key), id, title, updatedAt, current, answering, waiting };
    });
    // A new conversation gets its ID only once Claude has started on it.
    for (const { key, answering, waiting } of busy.values()) {
      view.sessions.unshift({ key, chat: chat(key), id: null, title: "新对话", updatedAt: null, current: true, answering, waiting });
    }
    for (const { key } of view.sessions) {
      const { model, fast, speed } = store.chat(key);
      view.chats.set(key, { model: model ?? defaultModel, fast, speed });
    }
    view.models = store.models();
    const rank = (session: SessionView) => (session.answering || session.waiting ? 0 : session.current ? 1 : 2);
    view.sessions.sort((a, b) => rank(a) - rank(b));
  } finally {
    store.close();
  }
}

export const viewBots = () => Promise.all(botNames().map(viewBot));

/** Makes a past session current, so that the chat's next message continues it. A running bot does it itself. */
export async function switchToSession(name: string, key: string, id: string): Promise<boolean> {
  const paths = botPaths(name);
  if (await getStatus(paths.socket)) return resumeSession(paths.socket, key, id);
  const store = new Store(paths.database);
  try {
    return store.switchSession(key, id) !== null;
  } finally {
    store.close();
  }
}

/** Turns fast mode of a chat on or off, and switches its model if one is given. A running bot does it itself. */
export async function switchFast(name: string, key: string, on: boolean, model?: string): Promise<boolean> {
  const paths = botPaths(name);
  if (await getStatus(paths.socket)) return setFast(paths.socket, key, on, model);
  const store = new Store(paths.database);
  try {
    store.setFast(key, on, model);
    return true;
  } finally {
    store.close();
  }
}

/** Deletes a session for good. A running bot does it itself, so that it can stop the answer first. */
export async function deleteSession(name: string, key: string, id: string): Promise<boolean> {
  const paths = botPaths(name);
  if (await getStatus(paths.socket)) return removeSession(paths.socket, key, id);
  const { workFolder } = loadConfig(paths.config);
  const store = new Store(paths.database);
  try {
    return await createRemoveSession({
      store,
      files: new ChatFiles(paths.files),
      work: workFolder ? new WorkFolders(workFolder, paths.shellSetup) : null,
      deleteTranscript: createDeleteTranscript(),
      stopAndWait: async () => {},
    })(key, id);
  } finally {
    store.close();
  }
}

/** Everything this bot keeps on this computer. Claude Code names a project folder after its working directory. */
export function dataPaths(name: string): string[] {
  const paths = botPaths(name);

  const separate: string[] = [];
  if (existsSync(paths.database)) {
    const store = new Store(paths.database);
    for (const { id } of store.allSessions()) {
      const folder = store.workFolder(id);
      if (folder) separate.push(folder, projectFolder(folder));
    }
    store.close();
  }
  return [
    ...separate,
    projectFolder(paths.workspace),
    paths.workspace,
    paths.memory,
    paths.files,
    ...["", "-wal", "-shm"].map((suffix) => paths.database + suffix),
    paths.socket,
    paths.shellSetup,
    paths.plist,
    paths.log,
    paths.config,
  ];
}
