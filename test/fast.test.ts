import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { fastModels, fastNote, fastPrice, modelName, speedOf, supportsFast, type Model } from "../src/fast.ts";
import { Store } from "../src/store.ts";

const models: Model[] = [
  { value: "default", resolvedModel: "claude-opus-5-6", displayName: "Default (recommended)" },
  { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus 5.6" },
  { value: "fable", resolvedModel: "claude-fable-5-2", displayName: "Fable 5.2", supportsFastMode: true },
  { value: "claude-opus-4-8", resolvedModel: "claude-opus-4-8", displayName: "Opus 4.8", supportsFastMode: true },
  { value: "claude-opus-5-5", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", supportsFastMode: true },
];

test("knows which models have fast mode, and names them", () => {
  expect(["fable", "claude-fable-5-2", "claude-opus-5-5[1m]"].map((name) => supportsFast(models, name))).toEqual([true, true, true]);
  // The last one is still listed by Claude Code, but its fast requests fail.
  expect([null, "opus", "claude-other-9", "claude-opus-4-8"].map((name) => supportsFast(models, name))).toEqual([false, false, false, false]);
  expect([null, "opus", "claude-opus-5-5", "claude-other-9"].map((name) => modelName(models, name))).toEqual(["Opus 5.6", "Opus 5.6", "Opus 5.5", "claude-other-9"]);
  expect(modelName([], null)).toBeNull();
  expect(fastModels(models).map((model) => model.value)).toEqual(["claude-opus-5-5", "fable"]);
  expect(fastPrice(models, "fable")).toContain("$16");
  // A model without a known price must not look free or cheap.
  expect(fastPrice(models, "claude-other-9")).toContain("高于");
});

test("tells how an answer went", () => {
  const report = { state: "on" as const, slow: false, creditsRejected: false };
  expect(speedOf(report)).toBe("fast");
  expect(speedOf({ ...report, state: "cooldown", slow: true })).toBe("limited");
  // Without credits Claude Code leaves fast mode on.
  expect(speedOf({ ...report, slow: true, creditsRejected: true })).toBe("no-credits");
  expect(speedOf({ ...report, state: "off", reason: "extra_usage_disabled" })).toBe("no-credits");
  expect(speedOf({ ...report, slow: true })).toBe("standard");
  expect(speedOf({ ...report, state: "off" })).toBe("standard");
});

test("says why a chat with fast mode on is not fast", () => {
  expect(fastNote(models, { model: "fable", speed: "fast" })).toBeNull();
  expect(fastNote(models, { model: "fable", speed: "limited" })).toContain("限流");
  expect(fastNote(models, { model: null, speed: null })).toContain("不支持");
  expect(fastNote([], { model: null, speed: null })).toBeNull();
});

test("opens a database from before fast mode, and forgets the last speed when the model changes", () => {
  const folder = mkdtempSync(join(tmpdir(), "fast-"));
  const path = join(folder, "state.db");
  const old = new Database(path, { create: true });
  old.run("CREATE TABLE chats (key TEXT PRIMARY KEY, session_id TEXT, model TEXT, effort TEXT)");
  old.run("INSERT INTO chats VALUES ('1', 's1', 'opus', 'max')");
  old.close();

  const store = new Store(path);
  const other = new Store(path);
  expect(store.chat("1")).toEqual({ sessionId: "s1", model: "opus", effort: "max", fast: false, speed: null });
  store.setFast("1", true, "fable");
  store.setSpeed("1", "limited");
  store.setModels(models);
  expect(other.chat("1")).toEqual({ sessionId: "s1", model: "fable", effort: "max", fast: true, speed: "limited" });
  expect(other.models()).toEqual(models);
  store.setModel("1", "claude-opus-5-5");
  expect(store.chat("1")).toMatchObject({ fast: true, speed: null });
  store.setFast("1", false);
  expect(store.chat("1")).toMatchObject({ model: "claude-opus-5-5", fast: false });
  store.close();
  other.close();
  rmSync(folder, { recursive: true });
});
