import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export function isEffort(value: unknown): value is Effort {
  return EFFORTS.includes(value as Effort);
}

export interface GroupConfig {
  requireMention: boolean;
  /** Empty means every member of the group. */
  allowedUsers: number[];
}

/** Where one bot keeps its files. */
export interface BotPaths {
  config: string;
  /** Fixed working directory, so sessions never depend on where the bot was started. */
  workspace: string;
  /** Folder with one file of notes per chat. */
  memory: string;
  database: string;
  /** Lets the console talk to the running bot. */
  socket: string;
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
  web: boolean;
  /** Keeps the Mac from sleeping while idle, for as long as the bot runs. */
  keepAwake: boolean;
  maxConcurrent: number;
}

/** The first bot. It has no name of its own in the file system. */
export const DEFAULT_BOT = "default";

/** Holds everything in one folder instead of the usual places. Meant for tests. */
const HOME_OVERRIDE = process.env.CLAUDE_TELEGRAM_HOME;
const CONFIG_DIR = HOME_OVERRIDE ? join(HOME_OVERRIDE, "config") : join(homedir(), ".config/claude-telegram-sessions");
const DATA_DIR = HOME_OVERRIDE ? join(HOME_OVERRIDE, "data") : join(homedir(), ".local/share/claude-telegram-sessions");
const LOG_DIR = HOME_OVERRIDE ? join(HOME_OVERRIDE, "logs") : join(homedir(), "Library/Logs");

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
    database: join(data, "state.db"),
    socket: join(data, "bot.sock"),
    plist: join(data, "launchd.plist"),
    log: join(LOG_DIR, `claude-telegram-sessions${first ? "" : `.${name}`}.log`),
  };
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
    });
  }

  return {
    token,
    owners,
    allowedUsers: ids(raw.allowed_users, "allowed_users"),
    groups,
    model: string(raw.model, "model"),
    effort: raw.effort as Effort | undefined,
    web: bool(raw.web, true, "web"),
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
