/** Writes the config file of a new bot. The token is typed here, checked with Telegram, and never printed. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Api } from "grammy";
import { describe } from "../src/bot.ts";
import { botNames, botPaths, DEFAULT_BOT, isBotName, loadConfig, parseConfig } from "../src/config.ts";
import { MAC } from "../src/platform.ts";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function askHidden(question: string): string {
  const echo = (on: boolean) => Bun.spawnSync(["stty", on ? "echo" : "-echo"], { stdin: "inherit" });
  echo(false);
  try {
    return (prompt(question) ?? "").trim();
  } finally {
    echo(true);
    console.log();
  }
}

function parseIds(text: string): number[] {
  const ids = text.split(/[\s,]+/).filter(Boolean).map(Number);
  if (!ids.every(Number.isSafeInteger)) fail("IDs must be numbers.");
  return ids;
}

const existing = botNames();
const name = process.argv[2] ?? (existing.includes(DEFAULT_BOT) ? fail("To add another bot, give it a name: bun run setup <name>") : DEFAULT_BOT);
if (!isBotName(name)) fail("A bot name may have up to 24 lowercase letters, digits and hyphens.");
const path = botPaths(name).config;
if (existsSync(path)) fail(`The bot "${name}" already exists.`);

const token = askHidden("Bot token from @BotFather (hidden):");
const username = await new Api(token).getMe().then(
  (me) => me.username,
  (error) => fail(`Telegram did not accept the token: ${describe(error)}`),
);
for (const other of existing) {
  let used: string | undefined;
  try {
    used = loadConfig(botPaths(other).config).token;
  } catch {
    // A broken config file of another bot is not this bot's problem.
  }
  if (used === token) fail(`The bot "${other}" already uses this token.`);
}
console.log(`Connected to @${username}.`);

// People who used the official plugin already have their IDs on this computer.
let owners: number[] = [];
let groups: number[] = [];
try {
  const access = JSON.parse(readFileSync(join(homedir(), ".claude/channels/telegram/access.json"), "utf8"));
  const users = (access.allowFrom ?? []).map(Number).filter(Number.isSafeInteger);
  const chats = Object.keys(access.groups ?? {}).map(Number).filter(Number.isSafeInteger);
  if (users.length === 1 && confirm(`Reuse your user ID and ${chats.length} group(s) from the official Telegram plugin?`)) {
    owners = users;
    groups = chats;
  }
} catch {
  // The plugin was never set up.
}

if (owners.length === 0) {
  owners = parseIds(prompt("Your numeric Telegram user ID:") ?? "");
  groups = parseIds(prompt("Group IDs, separated by commas (optional):") ?? "");
}

const config = `# Restart the bot after editing this file.
token = "${token}"

# Full control everywhere, including /new, /model and /effort in groups.
owners = [${owners.join(", ")}]

# Others who may chat with the bot privately, each in their own conversations.
allowed_users = []

# Defaults for chats that have not chosen their own.
# model = "sonnet"
# effort = "medium"

# Show in the chat what Claude is thinking and doing while it works on an answer.
# In a group, everyone sees it.
show_thinking = true

# Web search and page reading.
web = true

# Folders on this computer that Claude may read, never change, in private chats
# with an owner, for example ["~/code"].
read_folders = []

# The one folder where Claude may create files, run commands and install things,
# in private chats with an owner. Each conversation gets its own folder in it.
# Groups can use it too if they have "work = true" below.
# work_folder = "${MAC ? "/Users/Shared/ClaudeBot" : "~/ClaudeBot"}"

# Sites that commands may reach, besides package sites and GitHub.
allowed_domains = []

# Keep a Mac from sleeping while idle, for as long as this bot runs. No effect on Linux.
keep_awake = false

# How many chats may be answered at the same time.
max_concurrent = 2
${groups
  .map(
    (id) => `
[[groups]]
id = ${id}
require_mention = true
# Empty means every member of the group.
allowed_users = []
`,
  )
  .join("")}`;

try {
  parseConfig(config);
} catch (error) {
  fail(describe(error));
}
mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
writeFileSync(path, config, { mode: 0o600, flag: "wx" });
console.log(`Config saved. Start the bot with \`bun start${name === DEFAULT_BOT ? "" : ` ${name}`}\`, then open the console with \`bun run console\`.`);
