import type { SandboxSettings } from "@anthropic-ai/claude-agent-sdk";
import { closeSync, constants, mkdirSync, openSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReadAccess } from "./files.ts";

/** Where one session may create files. */
export interface Work {
  /** The only place where Claude can write. Shared by all sessions. */
  root: string;
  /** This session's own folder inside it. */
  folder: string;
}

/** Sites that package managers download from. Commands can reach no others. */
const PACKAGE_DOMAINS = [
  "pypi.org", "files.pythonhosted.org", "releases.astral.sh",
  "registry.npmjs.org", "registry.yarnpkg.com",
  "github.com", "api.github.com", "codeload.github.com", "*.githubusercontent.com",
  "index.crates.io", "static.crates.io", "crates.io",
  "*.julialang.org",
  "conda.anaconda.org", "repo.anaconda.com",
];

/**
 * Runs before every command. Programs that write to the home folder write to a
 * private one inside the work folder instead, so installed tools are shared by
 * all sessions and nothing is left elsewhere. The sandbox blocks the macOS
 * service that checks certificates, so tools are pointed to the file instead.
 */
const SHELL_SETUP = `export HOME="$CLAUDE_BOT_ROOT/.home"
export TMPDIR="$HOME/tmp"
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export npm_config_prefix="$HOME/.local"
export SSL_CERT_FILE=/etc/ssl/cert.pem JULIA_SSL_CA_ROOTS_PATH=/etc/ssl/cert.pem PIP_USE_DEPRECATED=legacy-certs
export GIT_TEMPLATE_DIR=
`;

function isPlainFolder(path: string): boolean {
  try {
    return realpathSync.native(path) === path;
  } catch {
    return false;
  }
}

export class WorkFolders {
  /** The root must be a real path. */
  constructor(
    readonly root: string,
    private readonly shellSetup: string,
    private readonly domains: string[] = [],
  ) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const folder of ["tmp", ".local/bin"]) mkdirSync(join(root, ".home", folder), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(shellSetup), { recursive: true, mode: 0o700 });
    writeFileSync(shellSetup, SHELL_SETUP, { mode: 0o600 });
  }

  /** Returns the session's folder, or makes one that is easy to recognize, such as "2026-12-24 Tax letter 1a2b3c4d". */
  open(existing: string | null, sessionId: string, title: string, now = new Date()): Work {
    if (existing && dirname(existing) === this.root && isPlainFolder(existing)) return { root: this.root, folder: existing };
    const words = title.replace(/[^\p{L}\p{N}]+/gu, " ").trim().slice(0, 30).trim();
    const day = now.toLocaleDateString("sv");
    const folder = join(this.root, [day, words, sessionId.slice(0, 8)].filter(Boolean).join(" ").replaceAll(" ", "-"));
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    return { root: this.root, folder };
  }

  /** Names of the other folders, the latest first, so Claude knows what is there. */
  others({ folder }: Work, limit = 40): string[] {
    return readdirSync(this.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && join(this.root, entry.name) !== folder)
      .map((entry) => ({ name: entry.name, time: statSync(join(this.root, entry.name)).mtimeMs }))
      .sort((a, b) => b.time - a.time)
      .slice(0, limit)
      .map((entry) => entry.name);
  }

  /** Adds a turn to the session's conversation.md, which other sessions can read. */
  log({ folder }: Work, prompt: string, reply: string, now = new Date()): void {
    // Commands can change this folder but the bot itself is not in the sandbox,
    // so it must not follow a link that leads out.
    if (!isPlainFolder(folder)) return;
    const { O_APPEND, O_CREAT, O_NOFOLLOW, O_WRONLY } = constants;
    const file = openSync(join(folder, "conversation.md"), O_APPEND | O_CREAT | O_NOFOLLOW | O_WRONLY, 0o600);
    try {
      writeSync(file, `## User, ${now.toLocaleString("sv")}\n\n${prompt}\n\n## Claude\n\n${reply}\n\n`);
    } finally {
      closeSync(file);
    }
  }

  remove(folder: string): void {
    if (dirname(folder) === this.root) rmSync(folder, { recursive: true, force: true });
  }

  /** Environment for Claude Code, which passes it on to commands. */
  environment({ root }: Work): Record<string, string> {
    return {
      CLAUDE_ENV_FILE: this.shellSetup,
      CLAUDE_BOT_ROOT: root,
      // Claude Code writes the output of commands here. Node aborts if it cannot inspect that file.
      CLAUDE_CODE_TMPDIR: join(root, ".home", "tmp"),
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
    };
  }

  /** What macOS enforces for every command, whatever Claude is talked into. */
  sandbox(access: ReadAccess): SandboxSettings {
    return {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      allowNewRepositories: true,
      network: { allowedDomains: [...PACKAGE_DOMAINS, ...this.domains], strictAllowlist: true },
      filesystem: {
        allowWrite: [this.root],
        denyRead: ["/Users", "/Volumes", "/private/tmp", "/private/var/folders"],
        allowRead: [this.root, access.attachments, ...access.folders, this.shellSetup],
      },
    };
  }
}
