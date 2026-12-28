/** How much of this computer the bots and their answers take up. */
import { readFileSync } from "node:fs";
import { MAC } from "../src/platform.ts";

export interface Usage {
  /** In percent of one core, so several busy cores add up to more than 100. Null until it has been measured twice. */
  cpu: number | null;
  /** In bytes. Memory that processes share is counted for each of them. */
  memory: number;
}

export interface Process {
  parent: number;
  memory: number;
  /** Processor time used since it started, in seconds. */
  seconds: number;
  /** The conversation that Claude Code was started for. */
  session: string | null;
}

export interface Sample {
  /** In milliseconds. */
  at: number;
  processes: Map<number, Process>;
}

export interface BotUsage {
  /** The bot with everything it has started. */
  total: Usage;
  /** What each answer in progress uses, with the commands that Claude runs. */
  sessions: Map<string, Usage>;
}

const LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/;
const SESSION = /\s--(?:session-id|resume)[= ]([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})(?!\S)/;

/** Reads the output of ps: ID, parent, memory in KB, processor time and command. */
export function parseProcesses(text: string): Map<number, Process> {
  const processes = new Map<number, Process>();
  for (const line of text.split("\n")) {
    const [, pid, parent, memory, time, command] = LINE.exec(line) ?? [];
    if (!pid) continue;
    const [clock, days = "0"] = time!.split("-").reverse();
    processes.set(Number(pid), {
      parent: Number(parent),
      memory: Number(memory) * 1024,
      seconds: Number(days) * 86_400 + clock!.split(":").reduce((sum, part) => sum * 60 + Number(part), 0),
      session: SESSION.exec(command!)?.[1] ?? null,
    });
  }
  return processes;
}

/** Linux counts in hundredths of a second here. The name before it is in parentheses, and may contain some itself. */
export function parseStat(text: string): number {
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return (Number(fields[11]) + Number(fields[12])) / 100;
}

/** The processes of this user. */
async function readProcesses(): Promise<Map<number, Process>> {
  const columns = ["pid=", "ppid=", "rss=", "time=", "command="].flatMap((column) => ["-o", column]);
  const ps = Bun.spawn([MAC ? "/bin/ps" : "ps", "xww", ...columns], {
    env: { ...process.env, LC_ALL: "C" },
    stdin: "ignore",
    stderr: "ignore",
    timeout: 2000,
  });
  const processes = parseProcesses(await ps.stdout.text());
  if (MAC) return processes;
  // On Linux, ps shows only whole seconds, which is too coarse for the time between two samples.
  for (const [pid, found] of processes) {
    try {
      found.seconds = parseStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
      // It has ended since.
      processes.delete(pid);
    }
  }
  return processes;
}

/** Null when there is no such process. */
export function measure(now: Sample, before: Sample | null, bot: number): BotUsage | null {
  if (!now.processes.has(bot)) return null;
  const children = Map.groupBy(now.processes.keys(), (pid) => now.processes.get(pid)!.parent);
  const elapsed = before && (now.at - before.at) / 1000;
  const empty = (): Usage => ({ cpu: elapsed ? 0 : null, memory: 0 });
  const total = empty();
  const sessions = new Map<string, Usage>();

  const visit = (pid: number, outer: string | null) => {
    const found = now.processes.get(pid)!;
    const session = outer ?? found.session;
    if (session && !sessions.has(session)) sessions.set(session, empty());
    for (const usage of [total, ...(session ? [sessions.get(session)!] : [])]) {
      usage.memory += found.memory;
      // One that was not there before has used all its time since.
      if (elapsed) usage.cpu! += (Math.max(0, found.seconds - (before.processes.get(pid)?.seconds ?? 0)) / elapsed) * 100;
    }
    for (const child of children.get(pid) ?? []) visit(child, session);
  };
  visit(bot, null);
  return { total, sessions };
}

let latest: Sample | null = null;
let before: Sample | null = null;
let reading: Promise<void> | null = null;

/** Both consoles can ask at once, and for several bots, so a sample serves everyone for a moment. */
async function sample(): Promise<void> {
  if (latest && Date.now() - latest.at < 900) return;
  reading ??= (async () => {
    const processes = await readProcesses();
    const at = Date.now();
    // After a long pause, the average since then says little about now.
    before = latest && at - latest.at < 10_000 ? latest : null;
    latest = { at, processes };
  })().finally(() => (reading = null));
  return reading;
}

/** Null if it cannot be told. */
export async function readUsage(bot: number): Promise<BotUsage | null> {
  try {
    await sample();
  } catch {
    // Without ps, everything else still works.
    return null;
  }
  return latest && measure(latest, before, bot);
}
