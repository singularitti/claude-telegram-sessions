import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { ChatFiles, readToSend, refuseTool, type ReadAccess } from "../src/files.ts";

let root: string;
let access: ReadAccess;
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "files-")));
  for (const folder of ["chat", "other", "open", "open-not"]) {
    mkdirSync(join(root, folder));
    writeFileSync(join(root, folder, "a.txt"), "x");
  }
  symlinkSync(join(root, "other"), join(root, "open", "link"));
  access = { attachments: join(root, "chat"), folders: [join(root, "open")], owner: true, work: null };
});
afterAll(() => rmSync(root, { recursive: true }));

const refused = (tool: string, input: Record<string, unknown>, to = access) => refuseTool(tool, input, to) !== null;

test("reads only inside this chat's files and the opened folders", () => {
  const read = (path: string) => refused("Read", { file_path: join(root, path) });
  expect(read("chat/a.txt")).toBe(false);
  expect(read("open/a.txt")).toBe(false);
  for (const path of ["other/a.txt", "open-not/a.txt", "open/link/a.txt", "open/missing"]) expect(read(path)).toBe(true);
  for (const path of [`${root}/open/../other/a.txt`, "a.txt", "~/a.txt", "/etc/hosts", undefined, 5]) {
    expect(refused("Read", { file_path: path })).toBe(true);
  }
  expect(refused("Read", { file_path: join(root, "open/a.txt") }, { ...access, folders: [] })).toBe(true);
});

test("searches cannot leave the folder, and other tools are refused", () => {
  const path = join(root, "open");
  expect(refused("Glob", { path, pattern: "**/*.txt" })).toBe(false);
  expect(refused("Grep", { path, pattern: "../x" })).toBe(false);
  for (const pattern of ["../other/*", "/etc/*", "~/*", "a/../../*", "{a,../other}/*"]) expect(refused("Glob", { path, pattern })).toBe(true);
  expect(refused("Glob", { pattern: "*" })).toBe(true);
  expect(refused("Grep", { path: root, pattern: "x" })).toBe(true);
  expect(refused("Bash", { file_path: join(root, "open/a.txt"), path })).toBe(true);
});

test("adds a plain text copy of documents", async () => {
  const files = new ChatFiles(join(root, "saved"));
  const saved = await files.save("-1:2", "7", "报告 1.rtf", new TextEncoder().encode("{\\rtf1\\ansi Hello there}"));
  expect(saved.path).toBe(join(root, "saved", "-1_2", "7-报告_1.rtf"));
  // On Linux, the program for this may not be installed. The file is kept all the same.
  if (process.platform === "darwin" || Bun.which("pandoc")) expect(await Bun.file(saved.text!).text()).toContain("Hello there");
  else expect(saved.text).toBeNull();
  const broken = await files.save("1", "8", "x.pdf", new TextEncoder().encode("not a pdf"));
  expect(broken.text).toBeNull();
});

test("writes only inside the work folder, and only when there is one", () => {
  const box = join(root, "box");
  mkdirSync(join(box, "session"), { recursive: true });
  symlinkSync(join(root, "other"), join(box, "session", "out"));
  symlinkSync(join(root, "new-file"), join(box, "session", "dangling"));
  const working = { ...access, work: { root: box, folder: join(box, "session") } };
  const write = (path: string) => refused("Write", { file_path: path }, working);
  for (const path of ["a.py", "new/deep/a.py", "../another/a.py"].map((p) => join(box, "session", p))) expect(write(path)).toBe(false);
  for (const path of ["out/a", "out/new/a", "dangling", ".git/hooks/pre-commit", "x/.claude/settings.json"]) {
    expect(write(join(box, "session", path))).toBe(true);
  }
  for (const path of [join(root, "other", "a"), `${box}/session/../../other/a`, `${box}-not/a`, "a.py", "/etc/a"]) expect(write(path)).toBe(true);
  expect(refused("Read", { file_path: join(root, "other/a.txt") }, working)).toBe(true);
  expect(refused("Bash", { command: "ls" }, working)).toBe(false);
  expect(refused("Bash", { command: "ls", dangerouslyDisableSandbox: true }, working)).toBe(true);
  for (const tool of ["Bash", "Write", "Edit"]) expect(refused(tool, { command: "ls", file_path: join(box, "a") })).toBe(true);
});

test("sends only files that Claude may read", () => {
  const send = (path: string) => readToSend(join(root, path), access);
  expect(send("chat/a.txt")).toEqual({ name: "a.txt", bytes: Buffer.from("x") });
  for (const path of ["other/a.txt", "open/link/a.txt", "open/missing"]) expect(() => send(path)).toThrow("Refused");
  expect(() => send("open")).toThrow("not a file");
  writeFileSync(join(root, "chat", "empty"), "");
  expect(() => send("chat/empty")).toThrow("empty");
  // Must not wait for someone to write into the pipe.
  Bun.spawnSync(["/usr/bin/mkfifo", join(root, "chat", "pipe")]);
  expect(() => send("chat/pipe")).toThrow("not a file");
  writeFileSync(join(root, "chat", "big"), "");
  truncateSync(join(root, "chat", "big"), 51 * 1024 * 1024);
  expect(() => send("chat/big")).toThrow("50 MB");
});
