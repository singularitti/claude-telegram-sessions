/** The start, stop, restart, status and purge commands. */
import { existsSync, rmdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { describe } from "../src/bot.ts";
import { botNames, botPaths, isBotName } from "../src/config.ts";
import { logoutWarning } from "./background.ts";
import { dataPaths, startBot, stopBot, viewBots, waitUntilOnline } from "./bots.ts";

async function start(name: string): Promise<boolean> {
  const problem = (await startBot(name)) ?? (await waitUntilOnline(name));
  if (problem) console.error(`${name}: ${problem}`);
  else console.log(`${name}: running in the background`);
  return !problem;
}

async function stop(name: string): Promise<boolean> {
  const stopped = await stopBot(name);
  if (stopped) console.log(`${name}: stopped`);
  else console.error(`${name}: could not be stopped`);
  return stopped;
}

async function purge(name: string): Promise<boolean> {
  const paths = dataPaths(name).filter((path) => existsSync(path));
  if (paths.length === 0) {
    console.log(`${name}: there is no data on this computer.`);
    return true;
  }
  console.log(`This permanently deletes the conversations, memory, settings and token of "${name}":\n`);
  for (const path of paths) console.log(`  ${path.replace(homedir(), "~")}`);
  if (!confirm("\nDelete all of it?")) return false;
  if (!(await stop(name))) return false;
  // Listed again, because the bot may have written more files while it was running.
  for (const path of dataPaths(name)) rmSync(path, { recursive: true, force: true });
  for (const path of [botPaths(name).database, botPaths(name).config]) {
    try {
      rmdirSync(dirname(path));
    } catch {
      // Not empty, because other bots or files of the user's are in it.
    }
  }
  console.log(`${name}: deleted`);
  return true;
}

async function main(action: string | undefined, name: string | undefined): Promise<boolean> {
  const all = botNames();
  if (name !== undefined && (!isBotName(name) || (!all.includes(name) && action !== "purge"))) {
    console.error(`There is no bot named "${name}".${all.length > 0 ? ` Bots: ${all.join(", ")}` : ""}`);
    return false;
  }
  const names = name === undefined ? all : [name];
  if (names.length === 0) {
    console.error("There are no bots yet. Run `bun run setup` first.");
    return false;
  }
  const each = async (run: (name: string) => Promise<boolean>) => (await Promise.all(names.map(run))).every(Boolean);

  if (action === "start" || action === "restart") {
    const warning = logoutWarning();
    if (warning) console.log(warning);
  }
  switch (action) {
    case "start":
      return each(start);
    case "stop":
      return each(stop);
    case "restart":
      return each(async (bot) => (await stop(bot)) && start(bot));
    case "status":
      for (const bot of await viewBots()) {
        if (!names.includes(bot.name)) continue;
        const active = bot.sessions.filter((session) => session.answering).length;
        const detail = bot.problem ?? `${bot.sessions.length} sessions, ${active} being answered`;
        console.log(`${bot.name}: ${bot.state}${bot.username ? `, ${bot.username}` : ""}, ${detail}`);
      }
      return true;
    case "purge":
      // Never more than one at a time, and never by guessing which one is meant.
      if (names.length > 1) {
        console.error(`Say which bot to delete: ${all.join(", ")}`);
        return false;
      }
      return purge(names[0]!);
    default:
      console.error("Usage: bun cli/service.ts start | stop | restart | status | purge [bot]");
      return false;
  }
}

try {
  process.exit((await main(process.argv[2], process.argv[3])) ? 0 : 1);
} catch (error) {
  console.error(describe(error));
  process.exit(1);
}
