/** Keeps bots running in the background, with launchd on macOS and systemd on Linux. */
import { mkdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { BotPaths } from "../src/config.ts";
import { MAC } from "../src/platform.ts";

const ROOT = resolve(import.meta.dir, "..");
const label = (name: string) => `claude-telegram-sessions.${name}`;

/** Settings from the shell that the bot also needs, since neither service passes them on. */
const ENV_KEYS = ["CLAUDE_TELEGRAM_HOME", "CLAUDE_CONFIG_DIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"];

/** Starts, stops and finds the background process of a bot. */
interface Service {
  isLoaded(name: string): boolean;
  /** Returns what went wrong, or null. */
  load(name: string, paths: BotPaths): string | null;
  unload(name: string): void;
}

const DOMAIN = `gui/${process.getuid!()}`;
const launchctl = (...args: string[]) => Bun.spawnSync(["launchctl", ...args]);
const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function plist(
  name: string,
  log: string,
  root = ROOT,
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
  <key>Label</key><string>${label(name)}</string>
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

/**
 * macOS starts agents at login only from ~/Library/LaunchAgents; this one lives
 * elsewhere, so it runs until it is stopped or the user logs out.
 */
const launchd: Service = {
  isLoaded: (name) => launchctl("print", `${DOMAIN}/${label(name)}`).exitCode === 0,
  load(name, paths) {
    mkdirSync(dirname(paths.plist), { recursive: true, mode: 0o700 });
    writeFileSync(paths.plist, plist(name, paths.log), { mode: 0o600 });
    const result = launchctl("bootstrap", DOMAIN, paths.plist);
    return result.exitCode === 0 ? null : `launchctl: ${result.stderr.toString().trim()}`;
  },
  unload: (name) => void launchctl("bootout", `${DOMAIN}/${label(name)}`),
};

const systemctl = (...args: string[]) => Bun.spawnSync(["systemctl", "--user", ...args]);

/** The command for a unit that exists only until it is stopped, so it does not start again by itself after a reboot. */
export function systemdRun(
  name: string,
  log: string,
  root = ROOT,
  bun = process.execPath,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const properties = {
    WorkingDirectory: root,
    Restart: "always",
    RestartSec: "30",
    TimeoutStopSec: "15",
    // Lets the bot end its answers itself instead of having them killed.
    KillMode: "mixed",
    StandardOutput: `append:${log}`,
    StandardError: `append:${log}`,
  };
  return [
    "systemd-run", "--user", "--quiet", "--collect", `--unit=${label(name)}`,
    ...Object.entries(properties).map(([key, value]) => `--property=${key}=${value}`),
    // Without the values, which other users could see in the list of processes. PATH is
    // where the sandbox finds bwrap and socat.
    ...["PATH", ...ENV_KEYS].filter((key) => env[key]).map((key) => `--setenv=${key}`),
    bun, join(root, "src/index.ts"), name,
  ];
}

const systemd: Service = {
  isLoaded: (name) =>
    systemctl("show", "--property=LoadState", "--value", `${label(name)}.service`).stdout.toString().trim() === "loaded",
  load(name, paths) {
    const result = Bun.spawnSync(systemdRun(name, paths.log));
    return result.exitCode === 0 ? null : `systemd-run: ${result.stderr.toString().trim()}`;
  },
  unload: (name) => void systemctl("stop", `${label(name)}.service`),
};

export const service = MAC ? launchd : systemd;

/** On Linux, everything a user runs may end when they log out. Returns how to prevent that, or null. */
export function logoutWarning(): string | null {
  if (MAC) return null;
  const linger = Bun.spawnSync(["loginctl", "show-user", userInfo().username, "--property=Linger", "--value"]);
  if (linger.stdout.toString().trim() === "yes") return null;
  return "The bots may stop when you log out of this computer. To keep them running, enter once: loginctl enable-linger";
}
