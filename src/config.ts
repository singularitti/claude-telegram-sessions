import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { isInside, MAC } from "./platform.ts";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export function isEffort(value: unknown): value is Effort {
  return EFFORTS.includes(value as Effort);
}

export interface GroupConfig {
  requireMention: boolean;
  /** Empty means every member of the group. */
  allowedUsers: number[];
  /** Lets everyone who may talk to the bot here use the work folder. */
  work: boolean;
}

/** Where one bot keeps its files. */
export interface BotPaths {
  config: string;
  /** Fixed working directory, so sessions never depend on where the bot was started. */
  workspace: string;
  /** Folder with one file of notes per chat. */
  memory: string;
  /** Files sent to the bot, one folder per chat. */
  files: string;
  database: string;
  /** Lets the console talk to the running bot. */
  socket: string;
  /** Prepares the shell for Claude's commands. */
  shellSetup: string;
  /** Only on macOS. */
  plist: string;
  log: string;
}

export interface Config {
  token: string;
  owners: number[];
  allowedUsers: number[];
  groups: Map<number, GroupConfig>;
  model?: string;
  effort?: Effort;
  /** Shows in the chat what Claude is thinking and doing while it works on an answer. */
  showThinking: boolean;
  web: boolean;
  /** Folders Claude may read in private chats with an owner. */
  readFolders: string[];
  /** The one folder where Claude may create files and run commands, in private chats with an owner and in groups with `work`. */
  workFolder?: string;
  /** Sites that commands may reach, besides those of package managers. */
  domains: string[];
  /** Keeps a Mac from sleeping while idle, for as long as the bot runs. Has no effect on Linux. */
  keepAwake: boolean;
  maxConcurrent: number;
}

/** The first bot. It has no name of its own in the file system. */
export const DEFAULT_BOT = "default";

/** Holds everything in one folder instead of the usual places. Meant for tests. */
const HOME_OVERRIDE = process.env.CLAUDE_TELEGRAM_HOME;
const CONFIG_DIR = HOME_OVERRIDE ? join(HOME_OVERRIDE, "config") : join(homedir(), ".config/claude-telegram-sessions");
const DATA_DIR = HOME_OVERRIDE ? join(HOME_OVERRIDE, "data") : join(homedir(), ".local/share/claude-telegram-sessions");
const LOG_DIR = HOME_OVERRIDE ? join(HOME_OVERRIDE, "logs") : join(homedir(), MAC ? "Library/Logs" : ".local/state/claude-telegram-sessions");

export function isBotName(name: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,23}$/.test(name);
}

export function botPaths(name: string): BotPaths {
  if (!isBotName(name)) throw new Error("A bot name may have up to 24 lowercase letters, digits and hyphens.");
  const first = name === DEFAULT_BOT;
  const data = first ? DATA_DIR : join(DATA_DIR, "bots", name);
  return {
    config: first ? join(CONFIG_DIR, "config.toml") : join(CONFIG_DIR, "bots", `${name}.toml`),
    workspace: join(data, "workspace"),
    memory: join(data, "memory"),
    files: join(data, "files"),
    database: join(data, "state.db"),
    socket: join(data, "bot.sock"),
    shellSetup: join(data, "shell.sh"),
    plist: join(data, "launchd.plist"),
    log: join(LOG_DIR, `claude-telegram-sessions${first ? "" : `.${name}`}.log`),
  };
}

/** Where Claude Code keeps the transcripts of sessions that ran in a folder. */
export function projectFolder(cwd: string): string {
  const claude = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  return join(claude, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
}

/** Every bot that has a config file, the first one first. */
export function botNames(): string[] {
  const folder = join(CONFIG_DIR, "bots");
  const others = existsSync(folder)
    ? readdirSync(folder)
        .filter((file) => file.endsWith(".toml"))
        .map((file) => file.slice(0, -".toml".length))
        .filter((name) => isBotName(name) && name !== DEFAULT_BOT)
        .sort()
    : [];
  return existsSync(botPaths(DEFAULT_BOT).config) ? [DEFAULT_BOT, ...others] : others;
}

function ids(value: unknown, name: string): number[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((id) => Number.isSafeInteger(id))) {
    throw new Error(`${name} must be a list of numeric Telegram IDs`);
  }
  return value;
}

function bool(value: unknown, fallback: boolean, name: string): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new Error(`${name} must be true or false`);
  return value;
}

function string(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value === "") throw new Error(`${name} must be a non-empty string`);
  return value;
}

/** Places with passwords, keys, the bot's token or other people's chats. */
const PRIVATE = [
  CONFIG_DIR,
  DATA_DIR,
  ...(process.env.CLAUDE_CONFIG_DIR ? [process.env.CLAUDE_CONFIG_DIR] : []),
  ...[".claude", ".ssh", ".gnupg", ".aws", "Library/Keychains", ".local/share/keyrings"].map((path) => join(homedir(), path)),
];

function real(path: string): string {
  return existsSync(path) ? realpathSync.native(path) : resolve(path);
}

function domains(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((name) => /^(\*\.)?([a-z0-9-]+\.)+[a-z]{2,}$/.test(name))) {
    throw new Error('allowed_domains must be a list such as ["example.org", "*.example.org"]');
  }
  return value;
}

function folders(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((path) => typeof path === "string")) {
    throw new Error(`${name} must name folders`);
  }
  return value.map((path: string) => {
    const full = path.replace(/^~(?=\/|$)/, homedir());
    if (!isAbsolute(full)) throw new Error(`${name} must use full paths or "~/": ${path}`);
    const folder = real(full);
    if (isInside(real(homedir()), folder)) throw new Error(`${name} cannot open the whole home folder: ${path}`);
    if (PRIVATE.map(real).some((secret) => isInside(folder, secret) || isInside(secret, folder))) {
      throw new Error(`${name} cannot include a folder with keys or bot data: ${path}`);
    }
    return folder;
  });
}

export function parseConfig(source: string): Config {
  const raw = Bun.TOML.parse(source) as Record<string, unknown>;

  const token = string(raw.token, "token");
  if (!token || !/^\d+:[\w-]+$/.test(token)) throw new Error("token must be a bot token from @BotFather");

  const owners = ids(raw.owners, "owners");
  if (owners.length === 0) throw new Error("owners must list at least one Telegram user ID");

  if (raw.effort !== undefined && !isEffort(raw.effort)) {
    throw new Error(`effort must be one of ${EFFORTS.join(", ")}`);
  }

  const maxConcurrent = raw.max_concurrent ?? 2;
  if (!Number.isInteger(maxConcurrent) || (maxConcurrent as number) < 1) {
    throw new Error("max_concurrent must be a positive integer");
  }

  const groups = new Map<number, GroupConfig>();
  if (raw.groups !== undefined && !Array.isArray(raw.groups)) throw new Error("groups must use [[groups]]");
  for (const group of (raw.groups ?? []) as Record<string, unknown>[]) {
    if (!Number.isSafeInteger(group.id)) throw new Error("groups.id must be a numeric Telegram chat ID");
    groups.set(group.id as number, {
      requireMention: bool(group.require_mention, true, "groups.require_mention"),
      allowedUsers: ids(group.allowed_users, "groups.allowed_users"),
      work: bool(group.work, false, "groups.work"),
    });
    if (group.work && raw.work_folder === undefined) throw new Error("groups.work needs a work_folder");
  }

  const workFolder = raw.work_folder === undefined ? undefined : folders([raw.work_folder], "work_folder")[0];
  // Commands reach the network through a socket in there, whose path Linux limits to 107 bytes.
  if (workFolder && !MAC && Buffer.byteLength(workFolder) > 60) throw new Error("work_folder must be a shorter path, of at most 60 bytes");

  return {
    token,
    owners,
    allowedUsers: ids(raw.allowed_users, "allowed_users"),
    groups,
    model: string(raw.model, "model"),
    effort: raw.effort as Effort | undefined,
    showThinking: bool(raw.show_thinking, true, "show_thinking"),
    web: bool(raw.web, true, "web"),
    readFolders: folders(raw.read_folders, "read_folders"),
    workFolder,
    domains: domains(raw.allowed_domains),
    keepAwake: bool(raw.keep_awake, false, "keep_awake"),
    maxConcurrent: maxConcurrent as number,
  };
}

export function loadConfig(path: string): Config {
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch {
    throw new Error("No config file found. Run `bun run setup` first.");
  }
  if (mode & 0o077) throw new Error("The config file holds the bot token: run `chmod 600` on it first.");
  return parseConfig(readFileSync(path, "utf8"));
}
