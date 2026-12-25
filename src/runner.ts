import { randomUUID } from "node:crypto";
import { SessionMissingError, type Reaction, type RunTurn } from "./claude.ts";
import type { Config } from "./config.ts";
import type { Speed } from "./fast.ts";
import { readToSend, type ChatFiles, type ReadAccess } from "./files.ts";
import type { MemoryFiles } from "./memory.ts";
import type { Step } from "./steps.ts";
import type { Store } from "./store.ts";
import type { Work, WorkFolders } from "./work.ts";

export type Outcome =
  /** `slowed` says why fast mode had no effect, the first time that happens. */
  | { kind: "ok"; text: string; restarted: boolean; slowed: Speed | null }
  | { kind: "stopped" }
  | { kind: "error"; error: unknown };

/** A message for Claude. */
export interface Prepared {
  prompt: string;
  /** Received files that belong to the message. */
  files: string[];
}

export interface Submission {
  /** May still be downloading. The message keeps its place in the queue meanwhile. */
  message: Prepared | Promise<Prepared>;
  title: string;
  /** Whether it comes from an owner in a private chat. */
  owner: boolean;
  /** Whether it may use the work folder, if there is one. */
  work: boolean;
  /** Sends a file to where the message came from. */
  sendFile(name: string, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
  /** Puts an emoji on the message. */
  react(emoji: Reaction, signal: AbortSignal): Promise<void>;
  /** Called with nothing when it is this message's turn, and then with everything Claude has done so far. */
  onSteps(steps: Step[], tokens: number): void;
}

interface Job extends Submission {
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
    private readonly files: ChatFiles,
    private readonly folders: WorkFolders | null,
    private readonly runTurn: RunTurn,
    private readonly config: Pick<Config, "model" | "effort" | "maxConcurrent" | "readFolders">,
  ) {}

  /** Returns null when the chat already has too many messages waiting. */
  submit(key: string, submission: Submission): Promise<Outcome> | null {
    const queue = this.queues.get(key) ?? [];
    if (queue.length >= MAX_QUEUED) return null;
    this.queues.set(key, queue);
    return new Promise((resolve) => {
      queue.push({ ...submission, abort: new AbortController(), resolve });
      this.pump();
    });
  }

  /** Stops the current turn and drops waiting messages. Returns how many were affected. */
  stop(key: string): number {
    const queue = this.queues.get(key) ?? [];
    this.queues.delete(key);
    for (const job of queue) {
      job.resolve({ kind: "stopped" });
      void this.discard(job);
    }
    const current = this.running.get(key);
    const stopped = current && !current.abort.signal.aborted ? 1 : 0;
    current?.abort.abort();
    // Claude can take seconds to let go of the conversation, and the chat need not wait for that.
    current?.resolve({ kind: "stopped" });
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

  /** Deletes the files of a message that never became part of a session. */
  private async discard(job: Job): Promise<void> {
    try {
      this.files.remove((await job.message).files);
    } catch {
      // The download failed, so there is nothing to delete.
    }
  }

  private async execute(key: string, job: Job): Promise<Outcome> {
    const { signal } = job.abort;
    job.onSteps([], 0);
    let recorded = false;
    let slowed: Speed | null = null;
    const attempt = async (sessionId: string | null, folder: string | null) => {
      const { prompt, files } = await job.message;
      signal.throwIfAborted();
      const chat = this.store.chat(key);
      // Chosen here, because the folder is named after the session.
      const newId = randomUUID();
      const work: Work | null = job.work && this.folders ? this.folders.open(folder, sessionId ?? newId, job.title) : null;
      const access: ReadAccess = {
        attachments: this.files.folder(key),
        folders: job.owner ? this.config.readFolders : [],
        owner: job.owner,
        work,
      };
      const reply = await this.runTurn({
        prompt,
        sessionId,
        newId,
        model: chat.model ?? this.config.model,
        effort: chat.effort ?? this.config.effort,
        fast: chat.fast,
        memory: {
          notes: () => this.memory.notes(key),
          // A turn stopped by its chat must not change anything afterwards.
          remember: (text) => (signal.aborted ? "Stopped." : this.memory.remember(key, text)),
          forget: (text) => (signal.aborted ? "Stopped." : this.memory.forget(key, text)),
        },
        access,
        sendFile: async (path) => {
          signal.throwIfAborted();
          const { name, bytes } = readToSend(path, access);
          await job.sendFile(name, bytes, signal);
        },
        react: async (emoji) => {
          signal.throwIfAborted();
          await job.react(emoji, signal);
        },
        signal,
        // A turn stopped by /new must not bring its session back, but it stays listed so it can be deleted.
        onSession: (id) => {
          recorded = true;
          this.store.recordSession(key, id, job.title, !signal.aborted);
          this.store.recordFiles(id, files);
          if (work) this.store.setWorkFolder(id, work.folder);
        },
        onSteps: (steps, tokens) => {
          if (!signal.aborted) job.onSteps(steps, tokens);
        },
        onSpeed: (speed) => {
          const now = this.store.chat(key);
          // Changed during the answer, which says nothing about the new setting.
          if (!now.fast || now.model !== chat.model) return;
          if (speed !== "fast" && speed !== now.speed) slowed = speed;
          this.store.setSpeed(key, speed);
        },
      });
      if (work && !signal.aborted) {
        try {
          this.folders!.log(work, prompt, reply);
        } catch (error) {
          // The reply matters more than its copy.
          console.error("Could not write conversation.md:", (error as Error).message);
        }
      }
      return reply;
    };

    try {
      const { sessionId } = this.store.chat(key);
      try {
        const text = await attempt(sessionId, sessionId && this.store.workFolder(sessionId));
        return signal.aborted ? { kind: "stopped" } : { kind: "ok", text, restarted: false, slowed };
      } catch (error) {
        if (!sessionId || signal.aborted || !(error instanceof SessionMissingError)) throw error;
        // The new session goes on in the same folder, so no work is lost.
        const folder = this.store.workFolder(sessionId);
        this.files.remove(this.store.files(sessionId));
        this.store.forgetSession(key, sessionId);
        const text = await attempt(null, folder);
        return signal.aborted ? { kind: "stopped" } : { kind: "ok", text, restarted: true, slowed };
      }
    } catch (error) {
      return signal.aborted ? { kind: "stopped" } : { kind: "error", error };
    } finally {
      if (!recorded) await this.discard(job);
    }
  }
}
