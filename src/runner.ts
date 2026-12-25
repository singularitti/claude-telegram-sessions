import { SessionMissingError, type RunTurn } from "./claude.ts";
import type { Config } from "./config.ts";
import type { MemoryFiles } from "./memory.ts";
import type { Store } from "./store.ts";

export type Outcome =
  | { kind: "ok"; text: string; restarted: boolean }
  | { kind: "stopped" }
  | { kind: "error"; error: unknown };

interface Job {
  prompt: string;
  title: string;
  abort: AbortController;
  resolve(outcome: Outcome): void;
  finished?: Promise<void>;
}

export interface Activity {
  key: string;
  answering: boolean;
  waiting: number;
}

const MAX_QUEUED = 10;

/** Runs one turn at a time per chat, and at most `maxConcurrent` turns overall. */
export class Runner {
  private readonly queues = new Map<string, Job[]>();
  private readonly running = new Map<string, Job>();

  constructor(
    private readonly store: Store,
    private readonly memory: MemoryFiles,
    private readonly runTurn: RunTurn,
    private readonly config: Pick<Config, "model" | "effort" | "maxConcurrent">,
  ) {}

  /** Returns null when the chat already has too many messages waiting. */
  submit(key: string, prompt: string, title: string): Promise<Outcome> | null {
    const queue = this.queues.get(key) ?? [];
    if (queue.length >= MAX_QUEUED) return null;
    this.queues.set(key, queue);
    return new Promise((resolve) => {
      queue.push({ prompt, title, abort: new AbortController(), resolve });
      this.pump();
    });
  }

  /** Stops the current turn and drops waiting messages. Returns how many were affected. */
  stop(key: string): number {
    const queue = this.queues.get(key) ?? [];
    this.queues.delete(key);
    for (const job of queue) job.resolve({ kind: "stopped" });
    const current = this.running.get(key);
    const stopped = current && !current.abort.signal.aborted ? 1 : 0;
    current?.abort.abort();
    return queue.length + stopped;
  }

  /** Stops the chat and waits until Claude has let go of the conversation. */
  async stopAndWait(key: string): Promise<void> {
    this.stop(key);
    await this.running.get(key)?.finished;
  }

  stopAll(): void {
    for (const key of new Set([...this.queues.keys(), ...this.running.keys()])) this.stop(key);
  }

  pending(key: string): number {
    return (this.queues.get(key)?.length ?? 0) + (this.running.has(key) ? 1 : 0);
  }

  /** Chats that are being answered or are waiting. */
  active(): Activity[] {
    return [...new Set([...this.running.keys(), ...this.queues.keys()])].map((key) => ({
      key,
      answering: this.running.has(key),
      waiting: this.queues.get(key)?.length ?? 0,
    }));
  }

  private pump(): void {
    for (const [key, queue] of this.queues) {
      if (this.running.size >= this.config.maxConcurrent) return;
      if (this.running.has(key)) continue;
      const job = queue.shift();
      if (queue.length === 0) this.queues.delete(key);
      if (!job) continue;
      this.running.set(key, job);
      job.finished = this.execute(key, job).then((outcome) => {
        this.running.delete(key);
        job.resolve(outcome);
        this.pump();
      });
    }
  }

  private async execute(key: string, job: Job): Promise<Outcome> {
    const { signal } = job.abort;
    const attempt = (sessionId: string | null) => {
      const chat = this.store.chat(key);
      return this.runTurn({
        prompt: job.prompt,
        sessionId,
        model: chat.model ?? this.config.model,
        effort: chat.effort ?? this.config.effort,
        memory: {
          notes: () => this.memory.notes(key),
          // A turn stopped by its chat must not change anything afterwards.
          remember: (text) => (signal.aborted ? "Stopped." : this.memory.remember(key, text)),
          forget: (text) => (signal.aborted ? "Stopped." : this.memory.forget(key, text)),
        },
        signal,
        // A turn stopped by /new must not bring its session back, but it stays listed so it can be deleted.
        onSession: (id) => this.store.recordSession(key, id, job.title, !signal.aborted),
      });
    };

    try {
      const { sessionId } = this.store.chat(key);
      try {
        const text = await attempt(sessionId);
        return signal.aborted ? { kind: "stopped" } : { kind: "ok", text, restarted: false };
      } catch (error) {
        if (!sessionId || signal.aborted || !(error instanceof SessionMissingError)) throw error;
        this.store.forgetSession(key, sessionId);
        const text = await attempt(null);
        return signal.aborted ? { kind: "stopped" } : { kind: "ok", text, restarted: true };
      }
    } catch (error) {
      return signal.aborted ? { kind: "stopped" } : { kind: "error", error };
    }
  }
}
