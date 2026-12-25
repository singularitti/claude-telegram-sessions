/** One message that shows what Claude is doing while it works on an answer. It is edited as the work goes on, and folded at the end. */
import { GrammyError, HttpError } from "grammy";
import { escape } from "./format.ts";
import { splitAnswer, type Step } from "./steps.ts";

/** How to change the message, in the chat it belongs to. */
export interface Board {
  send(html: string): Promise<number>;
  edit(id: number, html: string): Promise<unknown>;
  remove(id: number): Promise<unknown>;
}

/** All in milliseconds. */
export interface Pace {
  /** Quicker answers need no such message. */
  first: number;
  /** When to show that Claude is at work, even if there is nothing else to show yet. */
  silent: number;
  /** The least time between two changes. */
  every: number;
  /** When to change only the time that has passed, and when to try again after a failure. */
  idle: number;
}

/** When the next change may be made. Shared by all that is under way in a chat, since its topics have one limit together. */
export interface Gate {
  opensAt: number;
}

/** Short enough for the latest lines to stay on a phone's screen. */
const LIVE = 600;
/** Telegram's limit is 4096 characters after formatting, with the heading. */
const FOLDED = 3900;

const HEADINGS = { thinking: "💭 正在思考", tool: "🛠 正在使用工具", text: "✍️ 正在回答" };

/** Whether a step shows that Claude is at work on an answer, rather than writing one straight away. */
const isWork = ({ kind, text }: Step) => kind === "thinking" || (kind === "tool" && text !== "");

function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

/** The steps as plain text, or its end if it is too long. */
function textOf(steps: Step[], limit: number): string {
  const text = steps.map((step) => step.text.replace(/\n{2,}/g, "\n")).filter(Boolean).join("\n");
  // Does not begin with half an emoji.
  return text.length <= limit ? text : `…${text.slice(-limit).replace(/^[\uDC00-\uDFFF]/, "")}`;
}

/** How long Telegram wants the bot to wait, if that is what the error is about. */
function waitOf(error: unknown): number | undefined {
  const seconds = error instanceof GrammyError ? error.parameters.retry_after : undefined;
  return seconds === undefined ? undefined : seconds * 1000;
}

/**
 * Repeats a request when Telegram asks for a pause, so that an answer comes late rather than never.
 * With `pause`, also when the connection fails. This is only for what may arrive twice without harm.
 */
export async function patiently<T>(request: () => Promise<T>, pause?: number): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await request();
    } catch (error) {
      const wait = waitOf(error) ?? (error instanceof HttpError ? pause : undefined);
      if (wait === undefined || tries === 5) throw error;
      await Bun.sleep(wait);
    }
  }
}

export class Progress {
  private steps: Step[] = [];
  private tokens = 0;
  private startedAt: number | null = null;
  private endedAt = 0;
  private timer: Timer | undefined;
  private request: Promise<void> | null = null;
  private id: number | null = null;
  private shown = "";
  private shownAt = 0;
  private readyAt = 0;
  private readonly tickEvery: number;

  constructor(
    private readonly board: Board,
    private readonly pace: Pace,
    private readonly gate: Gate,
  ) {
    this.tickEvery = Math.min(200, pace.every);
  }

  /**
   * Takes everything that was done so far, and about how many tokens Claude has thought.
   * The first call, with nothing yet, starts the clock.
   */
  update(steps: Step[], tokens: number): void {
    this.steps = steps;
    this.tokens = tokens;
    if (this.startedAt !== null) return;
    this.startedAt = Date.now();
    this.readyAt = this.startedAt + this.pace.first;
    this.timer = setInterval(() => this.tick(this.startedAt!), this.tickEvery);
  }

  private tick(startedAt: number): void {
    const now = Date.now();
    if (this.request || now < this.readyAt || now < this.gate.opensAt) return;
    const doing = this.steps.findLast((step) => isWork(step) || step.text)?.kind ?? "thinking";
    // Some models hand over a thought only when it is complete. Until then, this number shows that there will be one.
    const thought = doing === "thinking" && this.tokens > 0 ? ` · 约 ${this.tokens} token` : "";
    const text = textOf(this.steps, LIVE);
    const news = doing + thought + text;
    if (this.id === null) {
      // An answer that needs no thinking is usually there in a moment.
      if (!this.steps.some(isWork) && now < startedAt + this.pace.silent) return;
    } else if (news === this.shown && now < this.shownAt + this.pace.idle) return;

    const heading = `${HEADINGS[doing]} · ${duration(now - startedAt)}${thought}`;
    this.request = this.show(`<b>${heading}</b>${text && `\n<blockquote>${escape(text)}</blockquote>`}`, news).finally(
      () => (this.request = null),
    );
  }

  private async show(html: string, news: string): Promise<void> {
    this.close(this.pace.every);
    try {
      if (this.id === null) this.id = await this.board.send(html);
      else await this.board.edit(this.id, html);
      this.shown = news;
      this.shownAt = Date.now();
      this.close(this.pace.every);
    } catch (error) {
      // Not worth a line in the log. If the chat cannot be reached at all, the answer fails too, and that is logged.
      const wait = waitOf(error);
      if (wait === undefined) this.readyAt = Date.now() + this.pace.idle;
      else this.close(wait);
    }
  }

  /** Closes the gate for a while. When it opens, whatever else is under way in the chat goes first. */
  private close(ms: number): void {
    this.gate.opensAt = Date.now() + ms;
    this.readyAt = this.gate.opensAt + this.tickEvery;
  }

  /** Ends the changes, so that the answer can follow. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.endedAt = Date.now();
    // Keeps the messages in order, but the answer must not depend on this one.
    if (this.id === null) await Promise.race([this.request, Bun.sleep(3000)]);
  }

  /** Folds what led to the answer, or takes the message away if nothing did. */
  async fold(answered: boolean): Promise<void> {
    await this.request;
    const { id } = this;
    if (id === null) return;
    // The answer has its own message. Without one, what was written of it stays here.
    const text = textOf(answered ? splitAnswer(this.steps).before : this.steps, FOLDED);
    const heading = `💭 思考过程${answered ? "" : "（已中断）"} · ${duration(this.endedAt - this.startedAt!)}`;
    // Nothing would correct this message later, so it is worth more than one try.
    await patiently(
      () => (text ? this.board.edit(id, `<b>${heading}</b>\n<blockquote expandable>${escape(text)}</blockquote>`) : this.board.remove(id)),
      this.pace.idle,
    );
  }
}
