import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "bun:test";
import { hiddenFolders, isInside } from "../src/platform.ts";
import { WorkFolders } from "../src/work.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "work-")));
afterAll(() => rmSync(root, { recursive: true }));

const work = new WorkFolders(join(root, "box"), join(root, "shell.sh"));
const session = work.open(null, "12345678-x", "Tax letter");
const access = { attachments: join(root, "chat"), folders: [], owner: true, work: session };

test("commands cannot read the home folder, and can write only in the work folder", () => {
  const { enabled, failIfUnavailable, allowUnsandboxedCommands, filesystem } = work.sandbox(access);
  expect({ enabled, failIfUnavailable, allowUnsandboxedCommands }).toEqual({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false });
  expect(filesystem!.allowWrite).toEqual([join(root, "box")]);
  expect(filesystem!.denyRead!.some((folder) => isInside(realpathSync(homedir()), folder))).toBe(true);
  for (const path of filesystem!.allowRead!) expect(isInside(realpathSync(homedir()), path)).toBe(false);
});

test("hides a home folder in an unusual place too", () => {
  const home = join(root, "people", "me");
  mkdirSync(home, { recursive: true });
  expect(hiddenFolders(home).some((folder) => isInside(home, folder))).toBe(true);
});

// With this variable, Claude Code on Linux lets commands read and write all of /home, despite the sandbox settings.
test.if(process.platform === "linux")("does not open the home folder on Linux by scrubbing the environment", () => {
  const environment = work.environment(session);
  expect(environment).not.toHaveProperty("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB");
  expect(isInside(environment.TMPDIR!, join(root, "box"))).toBe(true);
  expect(work.sandbox(access).credentials!.envVars).toContainEqual({ name: "CLAUDE_CODE_OAUTH_TOKEN", mode: "deny" });
});
