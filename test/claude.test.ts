import { expect, mock, test } from "bun:test";
import * as sdk from "@anthropic-ai/claude-agent-sdk";
import type { Step } from "../src/steps.ts";
import type { Usage } from "../src/usage.ts";

let asked: sdk.Options | undefined;
let usages: Usage[] = [];
let closed = 0;
mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  ...sdk,
  query: ({ options }: { options: sdk.Options }) => {
    asked = options;
    async function* messages() {
      yield { type: "assistant", message: { content: [{ type: "thinking", thinking: "This is for jane.doe@example.org." }] } };
      yield { type: "result", subtype: "success", result: "Hello jane.doe@example.org" };
    }
    return Object.assign(messages(), {
      supportedModels: async () => [],
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => usages.shift(),
      close: () => closed++,
    });
  },
}));
const { createGetUsage, createRunTurn } = await import("../src/claude.ts");

test("asks to see the thinking, and removes private details from it", async () => {
  const shown: Step[][] = [];
  const runTurn = createRunTurn({ web: false, workspace: "/nowhere" }, async () => ({ models: [], email: "jane.doe@example.org" }));
  const answer = await runTurn({
    prompt: "hi",
    sessionId: null,
    newId: "s1",
    fast: false,
    memory: { notes: () => [], remember: () => "", forget: () => "" },
    access: { attachments: "/nowhere", folders: [], owner: false, work: null },
    sendFile: async () => {},
    react: async () => {},
    signal: new AbortController().signal,
    onSession: () => {},
    onSteps: (steps) => shown.push(steps),
    onSpeed: () => {},
  });
  expect(asked).toMatchObject({ includePartialMessages: true, thinking: { type: "adaptive", display: "summarized" } });
  expect(shown).toEqual([[{ kind: "thinking", text: "This is for [已隐藏]." }]]);
  expect(answer).toBe("Hello [已隐藏]");
});

test("asks for the usage once more when the limits are missing, and closes Claude Code", async () => {
  const missing: Usage = { subscription_type: "max", rate_limits_available: true, rate_limits: null };
  const known: Usage = { ...missing, rate_limits: { five_hour: { utilization: 1, resets_at: null } } };
  const none: Usage = { subscription_type: null, rate_limits_available: false, rate_limits: null };
  const getUsage = createGetUsage({ web: false, workspace: "/nowhere" });
  usages = [missing, known, none, missing, missing, known];
  expect([await getUsage(), await getUsage(), await getUsage()]).toEqual([known, none, missing]);
  expect(usages).toEqual([known]);
  expect(closed).toBe(3);
});
