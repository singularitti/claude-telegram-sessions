import { expect, test } from "bun:test";
import { botPaths, parseConfig } from "../src/config.ts";

const base = 'token = "1:abc"\nowners = [7]\n';

test("reads groups and defaults", () => {
  const config = parseConfig(`${base}[[groups]]\nid = -100\n`);
  expect(config.groups.get(-100)).toEqual({ requireMention: true, allowedUsers: [] });
  expect(config.web).toBe(true);
  expect(config.maxConcurrent).toBe(2);
});

test("bots never share files, and names cannot leave the folder", () => {
  const first = Object.values(botPaths("default"));
  expect(Object.values(botPaths("work")).filter((path) => first.includes(path))).toEqual([]);
  for (const name of ["../x", "a/b", "", "A", "-a", "a".repeat(25)]) expect(() => botPaths(name)).toThrow("name");
});

test("rejects settings that would silently change who has access", () => {
  expect(() => parseConfig('token = "1:abc"')).toThrow("owners");
  expect(() => parseConfig('token = "1:abc"\nowners = ["7"]')).toThrow("owners");
  expect(() => parseConfig(`${base}[[groups]]\nid = -1\nallowed_users = "7"`)).toThrow("allowed_users");
  expect(() => parseConfig(`${base}[[groups]]\nid = -1\nrequire_mention = "no"`)).toThrow("require_mention");
  expect(() => parseConfig(`${base}effort = "huge"`)).toThrow("effort");
});
